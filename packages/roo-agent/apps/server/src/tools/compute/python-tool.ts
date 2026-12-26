/**
 * The `python` tool: a persistent, confined Python session per conversation
 * (the code interpreter). Offered in every access mode: on macOS the session
 * cannot write outside the conversation's workspace, has no network, and
 * cannot read the user's home folder unless the user chose Full access
 * (confine.ts). Elsewhere it is not confined, so outside Full access the
 * user is asked before code runs (code-approval.ts).
 *
 * Actions: run (default), wait (collect a cell that outlived its call),
 * install (add PyPI packages, wheels only), restart (end the session).
 */

import { join } from 'node:path'
import { z } from 'zod/v4'
import { truncateTail } from '../filesystem/utils'
import { ensureSandboxWorkspace } from '../sandbox/workspace'
import { sandboxConfinementSupported } from './confine'
import {
  acquireKernel,
  existingKernel,
  forgetKernel,
  KernelDiedError,
  type KernelReply,
  type PythonKernel,
  stopKernel,
} from './kernel'
import {
  ensurePythonRuntime,
  installPythonPackages,
  PREINSTALLED_PACKAGES,
  seedWorkspaceCaches,
} from './python-runtime'
import {
  attachPngs,
  type ComputeContext,
  type ComputeToolResult,
  errorText,
  fail,
  requireConversation,
  shownPath,
} from './result'

export const pythonInput = z
  .object({
    action: z
      .enum(['run', 'wait', 'install', 'restart'])
      .optional()
      .describe(
        'run (default): execute `code`. wait: collect the result of code that was still running when an earlier call returned. install: pip-install `packages`. restart: end the session and clear its variables.',
      ),
    code: z
      .string()
      .optional()
      .describe(
        'Python source for run. Variables, imports and functions persist across calls. If the last statement is an expression its value is returned (like a notebook cell).',
      ),
    packages: z
      .array(z.string().min(1).max(120))
      .max(20)
      .optional()
      .describe(
        'For install: PyPI requirements such as "networkx" or "statsmodels==0.14.4" (wheels only).',
      ),
  })
  .strict()

export type PythonInput = z.infer<typeof pythonInput>

export function pythonDescription(confined: boolean): string {
  const limits = confined
    ? 'The code has no network access and cannot write outside the workspace; add packages with action "install".'
    : 'The code is not confined on this computer: it runs with the user\'s own permissions, so keep it to the working directory unless the user asked for more. Add packages with action "install". Outside Full access Roo asks the user once per task before it runs code.'
  return `Run Python in a persistent session for this conversation (a code interpreter): variables, imports and functions stay defined between calls. Returns printed output, errors with traceback, the value of the last expression, and every matplotlib figure as an image (also saved as PNG in the workspace). Preinstalled: ${PREINSTALLED_PACKAGES.join(', ')}. Use it whenever you need to compute rather than estimate: arithmetic, statistics, data analysis on downloaded or extracted files, simulations, or to verify a numeric answer before entering or submitting it. The working directory is this conversation's sandbox workspace (shared with sandbox_* tools); files written there persist. ${limits} The first call may take a minute to set up Python. No time limit: long code keeps running until it finishes or the user presses Stop (which ends the session).`
}

export const PYTHON_DESCRIPTION = pythonDescription(
  sandboxConfinementSupported(),
)

function section(label: string, text: string | null | undefined): string {
  if (!text) return ''
  const kept = truncateTail(text.replace(/\s+$/, ''))
  const note = kept.truncated
    ? `(last ${kept.keptLines} of ${kept.totalLines} lines)\n`
    : ''
  return `${label}:\n${note}${kept.content}`
}

async function formatReply(
  reply: KernelReply,
  workspace: string,
  notes: string[],
  fullAccess = false,
): Promise<ComputeToolResult> {
  const figures = reply.figures ?? []
  const parts = [
    ...notes,
    section('Output', reply.stdout),
    section('Stderr', reply.stderr),
    section('Low-level output', reply.rawOutput),
    reply.error ? section('Error', reply.error) : '',
    section('Result', reply.result),
    reply.latex ? `LaTeX: ${reply.latex}` : '',
    figures.length > 0
      ? `Figures (saved in the workspace): ${figures.map((path) => shownPath(workspace, path)).join(', ')}`
      : '',
    reply.skippedFigures > 0
      ? `${reply.skippedFigures} more open figures were closed without saving (limit 8 per call).`
      : '',
  ].filter(Boolean)
  if (parts.length === notes.length) parts.push('Done (no output).')
  return {
    text: parts.join('\n\n'),
    ...(reply.error && { isError: true }),
    images: await attachPngs(workspace, figures, fullAccess),
  }
}

type Outcome =
  | { kind: 'done'; reply: KernelReply }
  | { kind: 'pending' }
  | { kind: 'aborted' }

/**
 * Waits for the running cell, the Stop signal, or the MCP call budget,
 * whichever comes first. Stop kills the session; the budget only hands back.
 */
async function awaitCell(
  kernel: PythonKernel,
  cell: Promise<KernelReply>,
  ctx: ComputeContext,
  started: number,
): Promise<Outcome> {
  const contenders: Promise<Outcome>[] = [
    cell.then((reply) => ({ kind: 'done' as const, reply })),
  ]
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  if (ctx.callBudgetMs !== undefined && ctx.callBudgetMs > 0) {
    const remaining = Math.max(0, ctx.callBudgetMs - (Date.now() - started))
    contenders.push(
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'pending' }), remaining)
      }),
    )
  }
  if (ctx.signal) {
    contenders.push(
      new Promise((resolve) => {
        onAbort = () => {
          kernel.kill()
          resolve({ kind: 'aborted' })
        }
        if (ctx.signal?.aborted) onAbort()
        else ctx.signal?.addEventListener('abort', onAbort, { once: true })
      }),
    )
  }
  try {
    return await Promise.race(contenders)
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) ctx.signal?.removeEventListener('abort', onAbort)
    // A cell left running past the budget may still fail later; that
    // failure is reported by the next wait, not as an unhandled rejection.
    cell.catch(() => {})
  }
}

function stillRunningText(kernel: PythonKernel): string {
  const seconds = Math.round(
    (Date.now() - (kernel.inflightStartedAt ?? Date.now())) / 1000,
  )
  return `Still running after ${seconds}s; the code keeps running in the session. Call python with action "wait" to collect the result, or action "restart" to stop it.`
}

async function finish(
  kernel: PythonKernel,
  cell: Promise<KernelReply>,
  ctx: ComputeContext,
  started: number,
  workspace: string,
  notes: string[],
): Promise<ComputeToolResult> {
  try {
    const outcome = await awaitCell(kernel, cell, ctx, started)
    if (outcome.kind === 'aborted') {
      return fail(
        'Stopped by the user: the Python session was ended and its variables are lost.',
      )
    }
    if (outcome.kind === 'pending') {
      return { text: [...notes, stillRunningText(kernel)].join('\n\n') }
    }
    return await formatReply(outcome.reply, workspace, notes, ctx.fullAccess)
  } catch (error) {
    if (error instanceof KernelDiedError) {
      forgetKernel(kernel)
      return fail([...notes, error.message].join('\n\n'))
    }
    throw error
  }
}

export async function runPython(
  args: PythonInput,
  ctx: ComputeContext,
): Promise<ComputeToolResult> {
  const started = Date.now()
  try {
    const conversationId = requireConversation(ctx)
    const action = args.action ?? 'run'
    if (action === 'restart') {
      return {
        text: stopKernel(conversationId)
          ? 'Ended the Python session; the next run starts fresh.'
          : 'No Python session was running.',
      }
    }
    if (action === 'install') {
      if (!args.packages?.length) return fail('install needs `packages`.')
      return { text: await installPythonPackages(args.packages, ctx.signal) }
    }
    const workspace = await ensureSandboxWorkspace(conversationId)
    if (action === 'wait') {
      const kernel = existingKernel(conversationId)
      if (!kernel?.inflight) {
        return { text: 'Nothing is running in the Python session.' }
      }
      return await finish(kernel, kernel.inflight, ctx, started, workspace, [])
    }
    if (!args.code?.trim()) return fail('run needs `code`.')
    const runtime = await ensurePythonRuntime(ctx.signal)
    const notes = runtime.setupNote ? [runtime.setupNote] : []
    const mplConfigDir = await seedWorkspaceCaches(workspace, runtime)
    if (ctx.signal?.aborted) {
      return fail('Stopped by the user before the code ran.')
    }
    const acquired = acquireKernel({
      conversationId,
      workspace,
      runtime,
      mplConfigDir,
      fullAccess: ctx.fullAccess ?? false,
    })
    notes.push(...acquired.notes)
    const kernel = acquired.kernel
    if (kernel.busy) {
      return fail(
        `${stillRunningText(kernel)} A new cell can run once it finishes.`,
      )
    }
    if (!kernel.confined) {
      notes.push(
        'Not confined: write and network confinement is macOS-only, so this code runs with your full permissions.',
      )
    }
    const cell = kernel.execute(args.code, join(workspace, 'figures'))
    return await finish(kernel, cell, ctx, started, workspace, notes)
  } catch (error) {
    return fail(errorText(error))
  }
}
