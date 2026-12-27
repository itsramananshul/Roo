/**
 * The sandbox_* tools, independent of how they are served.
 *
 * Two thin adapters expose these operations: ai-sdk-tools.ts for the native
 * agent loop (which knows the conversation's access mode) and mcp-tools.ts for
 * the shared /mcp catalogue that ACP CLI agents use. Both share the schemas,
 * descriptions and result text defined here, so the tools behave identically.
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve, win32 } from 'node:path'
import { z } from 'zod/v4'
import { describeOpened } from '../../lib/process-tree/process-tree'
import { resolveWorkspacePathFromRoot } from '../filesystem/path-boundary'
import { truncateTail } from '../filesystem/utils'
import {
  type BackgroundProcesses,
  fullAccessEnv,
  MACOS_TEMP_WRITE_DIRS,
  runSandboxCommand,
  sandboxConfinementSupported,
} from './exec'
import {
  ensureSandboxWorkspace,
  type SandboxPathResolver,
  sandboxList,
  sandboxRead,
  sandboxWrite,
} from './workspace'

/**
 * Full access is the user's explicit choice to let the agent act anywhere on
 * their computer: paths may be absolute (or start with ~) and are not held to
 * the workspace, and sandbox_exec runs without write confinement. Without it,
 * every path stays inside the conversation's workspace.
 */
export interface SandboxAccess {
  fullAccess?: boolean
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\'))
    return resolve(homedir(), path.slice(2))
  return path
}

function isAbsoluteAny(path: string): boolean {
  return isAbsolute(path) || win32.isAbsolute(path)
}

/** Resolves a tool path: anywhere under full access, workspace-only otherwise. */
export function sandboxPathResolver(
  access: SandboxAccess = {},
): SandboxPathResolver | undefined {
  if (!access.fullAccess) return undefined
  return async (root, path) => {
    const expanded = expandHome(path)
    return isAbsoluteAny(expanded) ? resolve(expanded) : resolve(root, expanded)
  }
}

export interface SandboxToolText {
  text: string
  isError?: boolean
}

export const sandboxWriteInput = z
  .object({
    path: z
      .string()
      .min(1)
      .describe(
        'File path relative to the sandbox workspace (absolute or ~ paths also work in full access).',
      ),
    content: z.string().describe('Text to write.'),
    append: z.boolean().optional().describe('Append instead of overwriting.'),
  })
  .strict()

export const sandboxReadInput = z
  .object({
    path: z
      .string()
      .min(1)
      .describe(
        'File path relative to the sandbox workspace (absolute or ~ paths also work in full access).',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Character offset to continue a long file from.'),
  })
  .strict()

export const sandboxListInput = z
  .object({
    path: z
      .string()
      .optional()
      .describe('Directory relative to the workspace (default ".").'),
    recursive: z.boolean().optional().describe('Include subdirectories.'),
  })
  .strict()

export const sandboxExecInput = z
  .object({
    command: z
      .string()
      .min(1)
      .describe('Shell command (sh -c on macOS/Linux, cmd /c on Windows).'),
    cwd: z
      .string()
      .optional()
      .describe(
        'Working directory: relative to the workspace, or any absolute or ~ path (default: the workspace root).',
      ),
  })
  .strict()

const WORKSPACE_NOTE =
  'Each conversation has its own private sandbox workspace directory that persists across turns.'

export const SANDBOX_DESCRIPTIONS = {
  write: `Write a text file into this conversation's sandbox workspace (parent directories are created). ${WORKSPACE_NOTE} Use it for scripts, data and intermediate files, then run them with sandbox_exec.`,
  read: `Read a text file from this conversation's sandbox workspace. ${WORKSPACE_NOTE}`,
  list: `List files in this conversation's sandbox workspace. ${WORKSPACE_NOTE}`,
}

export function sandboxExecDescription(
  confined: boolean,
  access: SandboxAccess = {},
): string {
  const base = `Run a shell command inside this conversation's sandbox workspace (the working directory) and return its exit code and output (stdout/stderr, last part kept if very long). Use it to run scripts, convert files or process data you saved with sandbox_write or tools that produced files. No time limit: the command runs until it exits or the user presses Stop, which kills it and its children.`
  if (access.fullAccess) {
    return `${base} FULL ACCESS: the user chose to let you act anywhere on their computer. The command is not confined: it can read, create, change and delete files in any folder the user can, install software and use the network, with the user's own permissions. \`cwd\` may be any absolute or ~ path. Be careful with destructive commands (rm, overwrites, git reset): only do what the user asked.`
  }
  return confined
    ? `${base} Confinement (macOS): file writes are only allowed inside the workspace and the temp dirs (/tmp, $TMPDIR); reads and network access are allowed, so the command can read the user's files but cannot modify them. Write outputs into the workspace.`
    : `${base} WARNING: on this OS the command is NOT confined (write confinement is macOS-only); it runs with the user's full permissions, so only run commands you would run in the user's own terminal.`
}

/** Unleased MCP clients have no conversation, so they have no workspace. */
function requireConversation(conversationId: string | undefined): string {
  if (!conversationId) {
    throw new Error(
      'The sandbox needs a conversation; it is unavailable to this client.',
    )
  }
  return conversationId
}

async function guarded(run: () => Promise<string>): Promise<SandboxToolText> {
  try {
    return { text: await run() }
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    }
  }
}

export function runSandboxWrite(
  conversationId: string | undefined,
  args: z.infer<typeof sandboxWriteInput>,
  access: SandboxAccess = {},
): Promise<SandboxToolText> {
  return guarded(async () => {
    const root = await ensureSandboxWorkspace(
      requireConversation(conversationId),
    )
    return sandboxWrite(
      root,
      args.path,
      args.content,
      args.append ?? false,
      sandboxPathResolver(access),
    )
  })
}

export function runSandboxRead(
  conversationId: string | undefined,
  args: z.infer<typeof sandboxReadInput>,
  access: SandboxAccess = {},
): Promise<SandboxToolText> {
  return guarded(async () => {
    const root = await ensureSandboxWorkspace(
      requireConversation(conversationId),
    )
    return sandboxRead(
      root,
      args.path,
      args.offset ?? 0,
      undefined,
      sandboxPathResolver(access),
    )
  })
}

export function runSandboxList(
  conversationId: string | undefined,
  args: z.infer<typeof sandboxListInput>,
  access: SandboxAccess = {},
): Promise<SandboxToolText> {
  return guarded(async () => {
    const root = await ensureSandboxWorkspace(
      requireConversation(conversationId),
    )
    const listing = await sandboxList(
      root,
      args.path ?? '.',
      args.recursive ?? false,
      sandboxPathResolver(access),
    )
    return `Workspace: ${root}\n${listing}`
  })
}

function section(label: string, output: string): string {
  if (!output) return ''
  const kept = truncateTail(output)
  const note = kept.truncated
    ? `(last ${kept.keptLines} of ${kept.totalLines} lines)\n`
    : ''
  return `${label}:\n${note}${kept.content}`
}

/** Hand-back for a command whose background processes outlived it. */
export function backgroundNote(background: BackgroundProcesses): string {
  const windows = 'pids' in background
  // Programs opened for the user get no stop command: it would lose their
  // unsaved work.
  if (windows && background.opened.length > 0) {
    const open = `The command finished. Still open: ${describeOpened(background.opened)}. What it writes from now on is not captured.`
    if (background.pids.length === 0) return open
    return `${open}\n${backgroundNote({ ...background, opened: [] })}`
  }
  const which = windows
    ? background.pids.length > 0
      ? ` (process ${background.pids.join(', ')})`
      : ''
    : ` (process group ${background.group})`
  // Windows gives the number of an ended process to the next one, so only a
  // process that was already running now is stopped, whatever has its number.
  const stop = windows
    ? background.pids.length > 0
      ? `powershell -NoProfile -Command "Get-Process -Id ${background.pids.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.StartTime.ToFileTimeUtc() -le ${background.startedBefore} } | Stop-Process -Force"`
      : undefined
    : `kill -TERM -${background.group}`
  const redirect = windows
    ? 'start /b cmd > out.log 2>&1'
    : 'cmd > out.log 2>&1 &'
  return `The command finished, but processes it started in the background are still running and kept its output open${which}. Output they write from now on is not captured.${stop ? ` To stop them: ${stop}.` : ''} To keep a background process's output, redirect it to a file (for example: ${redirect}) and read the file.`
}

export async function runSandboxExec(
  conversationId: string | undefined,
  args: z.infer<typeof sandboxExecInput>,
  signal?: AbortSignal,
  access: SandboxAccess = {},
): Promise<SandboxToolText> {
  let root: string
  let cwd: string
  const anywhere = sandboxPathResolver(access)
  try {
    root = await ensureSandboxWorkspace(requireConversation(conversationId))
    cwd = args.cwd
      ? anywhere
        ? await anywhere(root, args.cwd)
        : await resolveWorkspacePathFromRoot(root, args.cwd)
      : root
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    }
  }
  const cwdInfo = await stat(cwd).catch(() => null)
  if (!cwdInfo?.isDirectory()) {
    return {
      text: `Working directory ${cwd} ${cwdInfo ? 'is not a folder' : 'does not exist'}.`,
      isError: true,
    }
  }
  const confined = !access.fullAccess && sandboxConfinementSupported()
  const result = await runSandboxCommand({
    command: args.command,
    cwd,
    // The workspace root (not the cwd subdir) is what stays writable.
    writableDirs: confined ? [root, ...MACOS_TEMP_WRITE_DIRS] : undefined,
    confine: confined,
    ...(access.fullAccess ? { env: fullAccessEnv() } : {}),
    signal,
  })
  const status = result.aborted
    ? 'Stopped by the user (process tree killed).'
    : result.signal
      ? `Killed by ${result.signal}.`
      : `Exit code: ${result.exitCode}`
  const parts = [
    status,
    access.fullAccess
      ? 'Full access: not confined.'
      : confined
        ? 'Confined: writes outside the workspace and temp dirs are denied.'
        : 'Not confined: write confinement is macOS-only.',
    section('stdout', result.stdout),
    section('stderr', result.stderr),
    result.droppedBytes > 0
      ? `(${result.droppedBytes} earlier output bytes were dropped by the capture limit)`
      : '',
    result.background ? backgroundNote(result.background) : '',
    `Workspace: ${root}`,
  ].filter(Boolean)
  return {
    text: parts.join('\n\n'),
    isError: result.aborted || result.exitCode !== 0,
  }
}
