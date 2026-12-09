/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Authoritative browser-tool dispatch:
 *
 *   MCP adapter -> guards -> execute -> effects
 *
 * Guards may reject and effects may enrich server state. Effect failures never
 * replace the browser-tool result.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { withBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import {
  executeTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@roo/browser-mcp/tools/framework'
import { actionCacheRecorder } from '../../../lib/action-cache/action-cache-recorder'
import { siteRecipeRecorder } from '../../../lib/action-cache/site-recipes'
import { logger } from '../../../lib/logger'
import type { ActiveConversationRun } from '../conversation-runs'
import type { ConversationTabGroups } from './conversation-tab-groups'
import { applyActionCache } from './effects/action-cache'
import { applyConversationTabs } from './effects/conversation-tabs'
import { applyFailureStreaks } from './effects/failure-streaks'
import { applySiteRecipes } from './effects/site-recipes'
import { applyTabGroups } from './effects/tab-groups'
import { guardConversationRunning } from './guards/conversation-running'
import { guardReadOnly } from './guards/read-only'

export interface BrowserMcpLeaseScope {
  conversationId: string
  outputFileAccess: BrowserOutputFileAccess
}

export interface BrowserToolPageTrace {
  /** Only pages created by this call; these are eligible for agent grouping. */
  readonly created: Set<number>
}

export interface BrowserToolCall {
  tool: ToolDefinition
  args: Record<string, unknown>
  context: ToolContext
  lease?: BrowserMcpLeaseScope
  run?: ActiveConversationRun
  readOnly: boolean
  source: string
  trace: BrowserToolPageTrace
  tabGroups: Pick<ConversationTabGroups, 'addCreatedPages'>
}

export interface BrowserToolEffectContext {
  call: BrowserToolCall
  result: ToolResult
  durationMs: number
}

export type BrowserToolGuard = (call: BrowserToolCall) => ToolResult | null
export type BrowserToolEffect = (
  context: BrowserToolEffectContext,
) => ToolResult | undefined | Promise<ToolResult | undefined>

interface NamedToolGuard {
  name: string
  run: BrowserToolGuard
}

interface NamedToolEffect {
  name: string
  run: BrowserToolEffect
}

const GUARDS: readonly NamedToolGuard[] = [
  { name: 'conversation-running', run: guardConversationRunning },
  { name: 'read-only', run: guardReadOnly },
]

const EFFECTS: readonly NamedToolEffect[] = [
  { name: 'conversation-tabs', run: applyConversationTabs },
  { name: 'tab-groups', run: applyTabGroups },
  { name: 'action-cache', run: applyActionCache },
  { name: 'site-recipes', run: applySiteRecipes },
  { name: 'failure-streaks', run: applyFailureStreaks },
]

/** Dispatches one browser tool through the ordered server-owned pipeline. */
export async function dispatchBrowserTool(
  input: Omit<BrowserToolCall, 'trace'>,
): Promise<ToolResult> {
  const call: BrowserToolCall = {
    ...input,
    trace: { created: new Set() },
  }
  const startedAt = performance.now()
  const durationMs = () => Math.round(performance.now() - startedAt)

  const rejection = runGuards(call)
  if (rejection) return rejection

  const result = await executeBrowserTool(call)
  collectDeclaredPageEffects(call, result)
  return runEffects({
    call,
    result,
    durationMs: durationMs(),
  })
}

/** Returns the first rejection in declared guard order. */
export function runGuards(
  call: BrowserToolCall,
  guards: readonly NamedToolGuard[] = GUARDS,
): ToolResult | null {
  for (const guard of guards) {
    const rejection = guard.run(call)
    if (rejection) return rejection
  }
  return null
}

/** Runs ordered effects while preserving the latest valid tool result. */
export async function runEffects(
  context: BrowserToolEffectContext,
  effects: readonly NamedToolEffect[] = EFFECTS,
): Promise<ToolResult> {
  let result = context.result
  for (const effect of effects) {
    try {
      result = (await effect.run({ ...context, result })) ?? result
    } catch (error) {
      logger.warn('Browser MCP effect failed', {
        tool: context.call.tool.name,
        conversationId: context.call.run?.conversationId,
        effect: effect.name,
        error: errorText(error),
      })
    }
  }
  return result
}

async function executeBrowserTool(call: BrowserToolCall): Promise<ToolResult> {
  // No wall-clock cutoff: a tool call (a long OCR, a sandbox build, a slow
  // page) runs until it finishes. Stop still cancels it through the client's
  // request signal and the run's own abort signal.
  const signals = [call.context.signal, call.run?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  )
  const signal =
    signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals)
  const session = call.run
    ? trackBrowserSessionPages(
        call.context.session,
        call.trace,
        call.run,
        call.context.caller,
      )
    : call.context.session

  return await withBrowserOutputFileAccess(call.lease?.outputFileAccess, () =>
    executeTool(call.tool, call.args, {
      ...call.context,
      session,
      signal,
      // A playbook or scheduled run being recorded, or an ordinary chat run
      // learning site recipes, asks act for locators.
      captureLocators:
        actionCacheRecorder.isRecording(call.lease?.conversationId) ||
        siteRecipeRecorder.isActive(call.lease?.conversationId),
    }),
  )
}

function collectDeclaredPageEffects(
  call: BrowserToolCall,
  result: ToolResult,
): void {
  const action =
    typeof call.args.action === 'string' ? call.args.action : undefined
  if (call.tool.name !== 'tabs' || action !== 'new') return
  const page = asRecord(result.structuredContent)?.page
  const pageId =
    typeof page === 'number'
      ? page
      : typeof asRecord(page)?.pageId === 'number'
        ? (asRecord(page)?.pageId as number)
        : undefined
  if (pageId === undefined) return
  call.trace.created.add(pageId)
}

/** BrowserSession methods whose first argument is the page they work in. */
const PAGE_SCOPED_METHODS: ReadonlySet<PropertyKey> = new Set([
  'observe',
  'input',
  'nav',
])

/**
 * Wraps one call's BrowserSession so the open-ended `run` tool emits page facts
 * without mutating the shared session or leaking data across conversations.
 */
function trackBrowserSessionPages(
  session: BrowserSession,
  trace: BrowserToolPageTrace,
  run: ActiveConversationRun,
  caller: TabCaller | undefined,
): BrowserSession {
  // Every page the call actually touches glows for this run (see
  // ConversationRuns.markWorkingTabs); pages merely listed do not. Reading a
  // tab another agent is working in leaves its glow with that agent: with
  // several runs at once, one tab must never be claimed by two glows.
  // Presentation only: a failure here must never fail the tool call.
  const markWorking = (pageId: unknown) => {
    if (typeof pageId !== 'number') return
    try {
      const tabId = session.pages.getTabId(pageId)
      if (tabId === undefined) return
      if (caller && tabOwnershipOf(session).heldByOther(tabId, caller)) return
      run.markWorkingTabs([tabId])
    } catch {}
  }
  const trackedPages = new Proxy(session.pages, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value

      if (property === 'newPage') {
        return async (...args: unknown[]) => {
          // Creation is published before load waits or the rest of a `run`
          // script. A later tool failure cannot undo the tab that already exists.
          const options = args[1] as Parameters<
            BrowserSession['pages']['newPage']
          >[1]
          const pageId = await Reflect.apply(value, target, [
            args[0],
            {
              ...options,
              onCreated: (tabId: number) => {
                run.associateTabs([tabId])
                run.markWorkingTabs([tabId])
                options?.onCreated?.(tabId)
              },
            },
          ])
          if (typeof pageId === 'number') {
            trace.created.add(pageId)
          }
          return pageId
        }
      }
      if (property === 'getSession') {
        // Opening a page's CDP session is how tools without an observer
        // (read, web_read, tabs_read, a `run` script) reach a page.
        return async (...args: unknown[]) => {
          const pageSession = await Reflect.apply(value, target, args)
          markWorking(args[0])
          return pageSession
        }
      }
      return value.bind(target)
    },
  })

  return new Proxy(session, {
    get(target, property) {
      if (property === 'pages') return trackedPages
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (PAGE_SCOPED_METHODS.has(property)) {
        // observe/input/nav are how tools read, act on and navigate a page.
        // They run only after the tab guard admitted the call, so a refused
        // call never lights another conversation's or the user's tab.
        return (...args: unknown[]) => {
          const scoped = Reflect.apply(value, target, args)
          markWorking(args[0])
          return scoped
        }
      }
      return value.bind(target)
    },
  })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
