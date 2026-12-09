import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import type { TypeOf, ZodObject, ZodRawShape } from 'zod/v4'
import {
  type ContentItem,
  type ToolResult as ResponseToolResult,
  ToolResponse,
} from '../response'
import { handoffBlocksCall } from './challenge-handoff'
import {
  ELEMENT_TARGETING_TOOLS,
  isStaleTargetFailure,
  recoverySnapshotText,
} from './failure-recovery'
import { checkTabDrive, claimingSession, drivesPage } from './tab-guard'

export type ToolInputSchema = ZodObject<ZodRawShape>
export type ToolOutputSchema = ZodObject<ZodRawShape>

export interface ToolContext {
  session: BrowserSession
  defaultWindowId?: number
  defaultTabGroupId?: string
  signal?: AbortSignal
  /**
   * The calling MCP client abandons a tool call after about this long (the
   * `/mcp?call_budget_ms=` value; see call-budget.ts). Tools that can run
   * long hand back partial progress and a continuation before it runs out.
   * Undefined: the caller waits as long as the tool takes.
   */
  callBudgetMs?: number
  /**
   * Set by the server while a playbook or scheduled run is being recorded
   * into the action cache: `act` then reports a locator bundle for its
   * target (see action-cache/locator.ts) in its structured result.
   */
  captureLocators?: boolean
  /**
   * Who is calling, for tab ownership (tab-guard.ts). Set by the MCP layer for
   * conversation runs and external MCP sessions; undefined for in-process
   * helpers, which then bypass ownership.
   */
  caller?: TabCaller
  /**
   * False when nobody is watching this run (a scheduled job), so a hand-off to
   * the user cannot be answered. Undefined: unknown, assume attended.
   */
  attended?: boolean
}

export type ContentBlock = ContentItem
export type ToolResult = ResponseToolResult

export interface ToolAnnotations {
  /**
   * Human-readable display name shown in MCP clients (e.g. Claude Desktop's
   * tool call UI). Required for Claude Directory listings.
   */
  title?: string
  readOnlyHint?: boolean
  /**
   * True when the tool may modify or delete state, files, or data.
   * Meaningful only when readOnlyHint is not true. Destructive tools
   * always prompt the user before running in MCP clients that respect the
   * hint.
   */
  destructiveHint?: boolean
  /** True when repeated calls with the same args produce the same effect. */
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  description: string
  input: ToolInputSchema
  output?: ToolOutputSchema
  annotations?: ToolAnnotations
  handler: (
    args: Record<string, unknown>,
    ctx: ToolContext,
    response: ToolResponse,
  ) => Promise<ToolResult | undefined>
}

export function defineTool<S extends ToolInputSchema>(def: {
  name: string
  description: string
  input: S
  output?: ToolOutputSchema
  annotations?: ToolAnnotations
  handler: (
    args: TypeOf<S>,
    ctx: ToolContext,
    response: ToolResponse,
  ) => Promise<ToolResult | undefined>
}): ToolDefinition {
  return def as unknown as ToolDefinition
}

export function textResult(text: string, structured?: unknown): ToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(structured !== undefined && { structuredContent: structured }),
  }
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

export function clampTimeout(
  value: number | undefined,
  defaultMs: number,
  maxMs: number,
): number {
  if (value === undefined) return defaultMs
  if (!Number.isFinite(value) || value <= 0) return defaultMs
  return Math.min(Math.round(value), maxMs)
}

export function abortableDelay(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const timeout = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      clearTimeout(timeout)
      reject(abortError(signal?.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal.reason)
}

/** Races tool work against cancellation, including CDP calls that do not accept AbortSignal. */
async function abortable<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal)
  if (!signal) return operation

  let cleanup = () => {}
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(abortError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    cleanup = () => signal.removeEventListener('abort', onAbort)
  })

  try {
    return await Promise.race([operation, aborted])
  } finally {
    cleanup()
    void operation.catch(() => {})
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error(
    reason === undefined ? 'The operation was aborted.' : String(reason),
  )
  error.name = 'AbortError'
  return error
}

function resultText(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

/** Tools whose results carry the WebMCP catalog announcement (webmcp.ts). */
const ANNOUNCES_WEBMCP = new Set(['navigate', 'snapshot'])

/** Validate args, run the handler, and convert any failure into an instructive error result. */
export async function executeTool(
  def: ToolDefinition,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  throwIfAborted(ctx.signal)
  const parsed = def.input.safeParse(rawArgs ?? {})
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    return errorResult(`Invalid arguments for ${def.name}: ${detail}`)
  }

  const args = parsed.data as Record<string, unknown>
  if (ctx.caller) {
    if (typeof args.page === 'number' && drivesPage(def, args)) {
      const refusal = await checkTabDrive(ctx.session, ctx.caller, args.page)
      if (refusal) return errorResult(`${def.name}: ${refusal}`)
    }
    ctx = { ...ctx, session: claimingSession(ctx.session, ctx.caller) }
  }
  const midSolve = handoffBlocksCall(ctx.session, def.name, args)
  if (midSolve) return errorResult(`${def.name}: ${midSolve}`)

  const response = new ToolResponse()
  // Text of the failure, when the call failed, for the recovery step below.
  let failure: string | undefined
  try {
    const result = await abortable(def.handler(args, ctx, response), ctx.signal)
    if (result) response.appendResult(result)
    if (result?.isError) failure = resultText(result)
    if (
      result &&
      !result.isError &&
      ANNOUNCES_WEBMCP.has(def.name) &&
      typeof args.page === 'number'
    ) {
      // Loaded lazily: webmcp.ts itself depends on this module.
      const { webMcpCatalogNotice } = await import('./webmcp')
      const notice = await webMcpCatalogNotice(
        ctx.session,
        args.page,
        ctx.signal,
      )
      if (notice) response.appendResult(textResult(notice))
    }
    throwIfAborted(ctx.signal)
  } catch (err) {
    if (ctx.signal?.aborted || isAbortError(err)) throw err
    failure = `${def.name} failed: ${err instanceof Error ? err.message : String(err)}`
    response.error(failure)
  }

  // A stale or vanished target: look again now, so the model can retry with
  // fresh refs instead of repeating the call that just failed.
  if (
    failure !== undefined &&
    ELEMENT_TARGETING_TOOLS.has(def.name) &&
    typeof args.page === 'number' &&
    isStaleTargetFailure(failure)
  ) {
    const fresh = await recoverySnapshotText(
      ctx.session,
      args.page,
      ctx.signal,
    ).catch(() => undefined)
    if (fresh) response.text(fresh)
  }

  throwIfAborted(ctx.signal)
  const result = await abortable(
    response.buildForSession(ctx.session),
    ctx.signal,
  )
  throwIfAborted(ctx.signal)

  const pageId = (parsed.data as Record<string, unknown>).page
  if (typeof pageId === 'number') {
    const tabId = (
      ctx.session.pages as { getTabId?: (pageId: number) => number | undefined }
    ).getTabId?.(pageId)
    if (tabId !== undefined) {
      result.metadata = { ...result.metadata, tabId }
    }
  }

  return result
}
