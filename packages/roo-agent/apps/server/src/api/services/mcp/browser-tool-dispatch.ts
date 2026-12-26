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

import type {
  LoadWaitOptions,
  Navigation,
} from '@roo/browser-core/core/navigation'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { withBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { startCallBudget } from '@roo/browser-mcp/tools/call-budget'
import {
  executeTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@roo/browser-mcp/tools/framework'
import { keepTabLive } from '@roo/browser-mcp/tools/tab-guard'
import {
  actionCacheRecorder,
  type RequestRecording,
} from '../../../lib/action-cache/action-cache-recorder'
import { siteRecipeRecorder } from '../../../lib/action-cache/site-recipes'
import { getActionLedger } from '../../../lib/action-ledger/action-ledger-store'
import { logger } from '../../../lib/logger'
import type { DownloadOwners } from '../../../lib/risky-downloads/download-owners'
import type { RiskyDownloads } from '../../../lib/risky-downloads/risky-downloads'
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
  /** Asks or warns about files that may be harmful (lib/risky-downloads). */
  riskyDownloads?: Pick<
    RiskyDownloads,
    'watch' | 'report' | 'refusal' | 'owners'
  >
  readOnly: boolean
  source: string
  trace: BrowserToolPageTrace
  /** Recording of the request that made this call; a later one gets none. */
  recording?: RequestRecording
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
  input: Omit<BrowserToolCall, 'trace' | 'recording'>,
): Promise<ToolResult> {
  const call: BrowserToolCall = {
    ...input,
    trace: { created: new Set() },
    recording: actionCacheRecorder.current(input.lease?.conversationId),
  }
  const startedAt = performance.now()
  const durationMs = () => Math.round(performance.now() - startedAt)

  const rejection = runGuards(call)
  if (rejection) return rejection

  const result = await executeWithDownloadCheck(call)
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

/**
 * Runs the call, then adds what became of any risky download its caller has
 * started, waiting for the user's answer where they are asked.
 */
async function executeWithDownloadCheck(
  call: BrowserToolCall,
): Promise<ToolResult> {
  const { riskyDownloads } = call
  if (!riskyDownloads) return await executeBrowserTool(call)
  const budget = startCallBudget(call.context)
  // Before anything can start one: without events a download goes unseen.
  await riskyDownloads.watch().catch(() => undefined)
  const { caller } = call.context
  if (!caller) return await executeBrowserTool(call)
  const result = await executeBrowserTool(call)
  const messages = await riskyDownloads.report(caller.id, {
    signal: callSignal(call),
    budgetMs: budget.remainingMs(),
  })
  if (messages.length === 0) return result
  return {
    ...result,
    content: [
      ...result.content,
      ...messages.map((text) => ({ type: 'text' as const, text })),
    ],
  }
}

/** Stop cancels a call through its request signal and the run's own. */
function callSignal(call: BrowserToolCall): AbortSignal | undefined {
  const signals = [call.context.signal, call.run?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  )
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0]
}

async function executeBrowserTool(call: BrowserToolCall): Promise<ToolResult> {
  // No wall-clock cutoff: a tool call (a long OCR, a sandbox build, a slow
  // page) runs until it finishes. Stop still cancels it through the client's
  // request signal and the run's own abort signal.
  const signal = callSignal(call)
  const session = call.run
    ? trackBrowserSessionPages(
        call.context.session,
        call.trace,
        call.run,
        call.context.caller,
        call.tool.name === 'run',
        call.riskyDownloads?.owners,
      )
    : call.context.session

  return await withBrowserOutputFileAccess(call.lease?.outputFileAccess, () =>
    executeTool(call.tool, call.args, {
      ...call.context,
      session,
      signal,
      stopSignal: call.run?.signal,
      downloadRefusal: (guid, options) =>
        call.riskyDownloads?.refusal(guid, options) ??
        Promise.resolve(undefined),
      // A playbook or scheduled run being recorded, or an ordinary chat run
      // learning site recipes, asks act for locators.
      captureLocators:
        call.recording?.isRecording ||
        siteRecipeRecorder.isActive(call.lease?.conversationId),
      // Commit actions (order, pay, send...) are written down on disk before
      // they run, keyed by caller, so a step retried after a crash or a
      // restart is refused instead of done twice. Every caller (native and
      // ACP agents, external MCP clients) shares the one ledger.
      actionLedger: call.context.actionLedger ?? getActionLedger(),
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
  'screenshot',
  'screenshotForTarget',
  'cdpJsonForPage',
])

/** Raw CDP senders whose third argument is the session they talk to. */
const RAW_SEND_METHODS: ReadonlySet<PropertyKey> = new Set([
  'cdp',
  'cdpJson',
  'rawSend',
  'rawSendJson',
])

/** Raw CDP methods that act in a page, so a popup may follow them. */
const RAW_ACTIONS =
  /^(Input|WebMCP)\.|^Runtime\.(evaluate|callFunctionOn)$|^Page\.(navigate|reload|handleJavaScriptDialog)/

/**
 * Wraps one call's BrowserSession so the open-ended `run` tool emits page facts
 * without mutating the shared session or leaking data across conversations.
 */
function trackBrowserSessionPages(
  session: BrowserSession,
  trace: BrowserToolPageTrace,
  run: ActiveConversationRun,
  caller: TabCaller | undefined,
  scripted: boolean,
  downloads: DownloadOwners | undefined,
): BrowserSession {
  // Every page the call actually touches glows for this run (see
  // ConversationRuns.markWorkingTabs); pages merely listed do not. Reading a
  // tab another agent is working in leaves its glow with that agent: with
  // several runs at once, one tab must never be claimed by two glows.
  // The run's own tabs count as used by it here too: a `run` script names its
  // pages nowhere else, and a tab it works in must not go idle.
  // A failure here must never fail the tool call.
  const markWorking = (pageId: unknown) => {
    if (typeof pageId !== 'number') return
    try {
      const tabId = session.pages.getTabId(pageId)
      if (tabId === undefined) return
      if (caller) {
        const ownership = tabOwnershipOf(session)
        if (ownership.heldByOther(tabId, caller)) return
        ownership.touch(tabId, caller.id)
        // Its last run's end let the tab go back to the background.
        if (ownership.view(tabId, caller).kind === 'you') {
          void keepTabLive(session, pageId)
        }
      }
      run.markWorkingTabs([tabId])
    } catch {}
  }
  // When the call acts in a page, so that a popup opening then is told from
  // one the user opens in the same tab (browser-mcp tab-guard.ts).
  const startAction = (pageId: unknown): (() => void) => {
    if (typeof pageId !== 'number' || !caller) return () => {}
    try {
      const tabId = session.pages.getTabId(pageId)
      if (tabId === undefined) return () => {}
      return tabOwnershipOf(session).startAction(tabId, caller.id)
    } catch {
      return () => {}
    }
  }
  // A `run` script can skip the SDK and drive a tab over raw CDP: through
  // cdp()/cdpJson() with a session id, or the connection itself (attach to
  // a target, then talk to that session). Sessions the script attaches are
  // not the page manager's, so they are remembered here for this call.
  const scriptSessions = new Map<string, string>()
  const pageOfTarget = (targetId: unknown): number | undefined => {
    if (typeof targetId !== 'string') return undefined
    try {
      return session.pages.getInfoByTarget(targetId)?.pageId
    } catch {
      return undefined
    }
  }
  const pageOfSession = (sessionId: unknown): number | undefined => {
    if (typeof sessionId !== 'string') return undefined
    const attached = scriptSessions.get(sessionId)
    if (attached) return pageOfTarget(attached)
    try {
      return session.pages.getInfoBySession(sessionId)?.pageId
    } catch {
      return undefined
    }
  }
  const noteAttach = (params: unknown, attached: unknown) => {
    const targetId = asRecord(params)?.targetId
    if (typeof targetId !== 'string') return
    const sessionId = asRecord(attached)?.sessionId
    if (typeof sessionId === 'string') scriptSessions.set(sessionId, targetId)
    markWorking(pageOfTarget(targetId))
  }
  // A tab the script opens past the SDK is the caller's as well.
  const noteCreated = async (created: unknown) => {
    const targetId = asRecord(created)?.targetId
    if (!caller || typeof targetId !== 'string') return
    downloads?.noteOpened(caller.id, targetId)
    await session.pages.list().catch(() => undefined)
    const tabId = session.pages.getInfoByTarget(targetId)?.tabId
    if (tabId !== undefined) tabOwnershipOf(session).claim(tabId, caller)
  }
  const noteAnswer = async (method: unknown, params: unknown, raw: unknown) => {
    const result = typeof raw === 'string' ? safeJson(raw) : raw
    if (method === 'Target.attachToTarget') {
      noteAttach(typeof params === 'string' ? safeJson(params) : params, result)
    } else if (method === 'Target.createTarget') {
      await noteCreated(result)
    }
  }
  /** Sends a raw `method`, noting an address that turns out to be a download. */
  const send = async (method: unknown, work: () => unknown) => {
    const isDownload = caller && downloads?.noteSending(caller.id)
    const result = await work()
    if (method !== 'Page.navigate') return result
    const answer = asRecord(
      typeof result === 'string' ? safeJson(result) : result,
    )
    if (answer?.isDownload === true && typeof answer.frameId === 'string') {
      isDownload?.(answer.frameId)
    }
    return result
  }
  const rawSender =
    (value: (...args: unknown[]) => unknown, target: object) =>
    async (...args: unknown[]) => {
      if (RAW_ACTIONS.test(String(args[0]))) {
        startAction(pageOfSession(args[2]))()
      }
      const result = await send(args[0], () =>
        Reflect.apply(value, target, args),
      )
      markWorking(pageOfSession(args[2]))
      await noteAnswer(args[0], args[1], result)
      return result
    }
  /** Driving one's own tab, or one the user handed over, is using it. */
  const drive = (pageId: unknown) => {
    if (!caller || typeof pageId !== 'number') return
    const tabId = session.pages.getTabId(pageId)
    if (tabId !== undefined) {
      tabOwnershipOf(session).checkDrive(tabId, caller)
    }
  }
  const trackConnection = (connection: object) =>
    new Proxy(connection, {
      get(target, property) {
        const value = Reflect.get(target, property, target)
        if (property === 'Target' && value && typeof value === 'object') {
          return new Proxy(value, {
            get(domain, method) {
              const fn = Reflect.get(domain, method, domain)
              if (typeof fn !== 'function') return fn
              return async (params: unknown, ...rest: unknown[]) => {
                const answer = await Reflect.apply(fn, domain, [
                  params,
                  ...rest,
                ])
                await noteAnswer(`Target.${String(method)}`, params, answer)
                return answer
              }
            },
          })
        }
        if (typeof value !== 'function') return value
        if (RAW_SEND_METHODS.has(property)) return rawSender(value, target)
        if (property === 'session') {
          return (...args: unknown[]) => {
            const scoped = Reflect.apply(value, target, args)
            const pageId = pageOfSession(args[0])
            markWorking(pageId)
            // What the script does with it is not seen, here and below.
            if (scripted) startAction(pageId)()
            return scoped
          }
        }
        return value.bind(target)
      },
    })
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
      if (property === 'getAttachedSession') {
        return (...args: unknown[]) => {
          const pageSession = Reflect.apply(value, target, args)
          if (pageSession) markWorking(args[0])
          return pageSession
        }
      }
      if (property === 'getSession') {
        // Opening a page's CDP session is how tools without an observer
        // (read, web_read, tabs_read, a `run` script) reach a page.
        return async (...args: unknown[]) => {
          const pageSession = await Reflect.apply(value, target, args)
          markWorking(args[0])
          if (scripted) startAction(args[0])()
          return pageSession
        }
      }
      return value.bind(target)
    },
  })

  let trackedConnection: object | undefined
  return new Proxy(session, {
    get(target, property) {
      if (property === 'pages') return trackedPages
      const value = Reflect.get(target, property, target)
      // The private connection is what `run` scripts reach for raw CDP. Not
      // `protocol`: tools key per-browser state (tab ownership, kept-live
      // sessions) by that object, and a proxy would split those tables.
      if (property === 'connection' && value && typeof value === 'object') {
        trackedConnection ??= trackConnection(value)
        return trackedConnection
      }
      if (typeof value !== 'function') return value
      if (RAW_SEND_METHODS.has(property)) return rawSender(value, target)
      if (PAGE_SCOPED_METHODS.has(property)) {
        // observe/input/nav are how tools read, act on and navigate a page.
        // They run only after the tab guard admitted the call, so a refused
        // call never lights another conversation's or the user's tab.
        return (...args: unknown[]) => {
          if (
            property === 'cdpJsonForPage' &&
            RAW_ACTIONS.test(String(args[1]))
          ) {
            startAction(args[0])()
          }
          const scoped =
            property === 'cdpJsonForPage'
              ? send(args[1], () => Reflect.apply(value, target, args))
              : Reflect.apply(value, target, args)
          markWorking(args[0])
          if (property === 'input' || property === 'nav') drive(args[0])
          const noted =
            property === 'nav' && caller && downloads
              ? notingDownloads(scoped as Navigation, () =>
                  downloads.noteSending(caller.id),
                )
              : scoped
          return property === 'input' || property === 'nav'
            ? trackActions(noted, property, () => startAction(args[0]))
            : scoped
        }
      }
      return value.bind(target)
    },
  })
}

/** Input methods that only read the page. */
const INPUT_READS: ReadonlySet<PropertyKey> = new Set([
  'readField',
  'readFocusedField',
  'focusedNode',
])

/** Notes each method call on a page's `input` or `nav` as an action there. */
function trackActions(
  scoped: unknown,
  kind: 'input' | 'nav',
  startAction: () => () => void,
): unknown {
  if (typeof scoped !== 'object' || scoped === null) return scoped
  return new Proxy(scoped, {
    get(target, method) {
      const value = Reflect.get(target, method, target)
      if (typeof value !== 'function') return value
      if (INPUT_READS.has(method)) return value.bind(target)
      return (...args: unknown[]) => {
        const done = startAction()
        let acting: Promise<unknown> | undefined
        try {
          const result = Reflect.apply(value, target, args)
          // A click may first wait for its element. A navigation has acted
          // once it started; what follows is only the page loading.
          if (kind === 'input' && result instanceof Promise) acting = result
          return result
        } finally {
          if (acting) void acting.then(done, done)
          else done()
        }
      }
    },
  })
}

/** The page's navigation, noting which addresses turn out to be downloads. */
function notingDownloads(
  nav: Navigation,
  noteSending: () => (frameId: string) => void,
): Navigation {
  return new Proxy(nav, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property !== 'goto') return value.bind(target)
      return (url: string, options?: LoadWaitOptions) =>
        target.goto(url, { ...options, onDownload: noteSending() })
    },
  })
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
