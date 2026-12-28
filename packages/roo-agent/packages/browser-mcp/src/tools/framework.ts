import type {
  PendingDialog,
  PendingNavigation,
} from '@roo/browser-core/core/page-ui'
import { PageUnresponsiveError } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import type { TypeOf, ZodObject, ZodRawShape } from 'zod/v4'
import {
  type ContentItem,
  type ToolResult as ResponseToolResult,
  ToolResponse,
} from '../response'
import type { ActionLedger } from './action-ledger'
import { handoffBlocksCall, handoffBlocksCallAsync } from './challenge-handoff'
import {
  ELEMENT_TARGETING_TOOLS,
  isStaleTargetFailure,
  recoverySnapshotText,
} from './failure-recovery'
import { answerLeaveDialogsOf } from './leave-dialog'
import { noteOutputSource, UNCHECKED_SOURCE } from './output-file'
import { GatedCall, type PageGate, PageGateRefusal } from './page-gate'
import { formatDialogNote, pageUiOf, quotePageText } from './page-ui-notes'
import {
  type ParkedWorkStore,
  parkedWorkOf,
  parkKey,
  type StartedWork,
} from './parked-work'
import { hiddenPageNamed } from './private-tabs'
import {
  checkTabDrive,
  claimingSession,
  drivesPage,
  noteTabUse,
  watchOwnPopups,
} from './tab-guard'

export type ToolInputSchema = ZodObject<ZodRawShape>
export type ToolOutputSchema = ZodObject<ZodRawShape>

export interface ToolContext {
  session: BrowserSession
  /**
   * The session behind the checked one a script gets in Auto and Manual, by
   * which what is known of the browser (such as open sign-ins) is kept.
   */
  innerSession?: BrowserSession
  defaultWindowId?: number
  defaultTabGroupId?: string
  signal?: AbortSignal
  /**
   * The user's Stop for the whole run. Work handed back to the agent goes on
   * after its call has ended (parked-work.ts), and this ends it. `signal`
   * cannot: it also fires when the call's request is closed after its reply.
   */
  stopSignal?: AbortSignal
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
   * False when nobody is watching this run (a scheduled job): a question gets
   * its answer late or never. Undefined: unknown, assume attended.
   */
  attended?: boolean
  /**
   * True when the chat is in Full access at the moment of this call: the
   * agent finishes without asking the user. Undefined: unknown, assume not.
   */
  fullAccess?: boolean
  /**
   * The chat's access mode now, when the user made it stricter since this call
   * began: a commit action that has not run yet then asks first.
   */
  stricterAccessMode?: () => string | undefined
  /**
   * Set by the server in Auto and Manual mode: asks the user before a call
   * opens, reads or uploads what needs their yes (page-gate.ts).
   */
  pageGate?: PageGate
  /**
   * Set by the server for conversations: resolves once it is settled whether
   * a download may be kept (the user may be asked first), with the reason
   * when it may not. Called before its path is given to the agent.
   */
  downloadRefusal?: (
    guid: string,
    options: { signal?: AbortSignal; budgetMs?: number },
  ) => Promise<string | undefined>
  /**
   * Where `act` writes down commit actions (place order, pay, send...) before
   * running them, so a retried step cannot do one twice; see action-ledger.ts.
   * The server passes a ledger that survives restarts. Undefined: no
   * bookkeeping, act runs every call as asked.
   */
  actionLedger?: ActionLedger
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
  /** Description shown in Full access when `description` says to ask first. */
  fullAccessDescription?: string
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
  fullAccessDescription?: string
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
export async function abortable<T>(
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

function errorMessage(error: unknown, fullAccess?: boolean): string {
  if (error instanceof PageUnresponsiveError) {
    return error.messageFor(fullAccess)
  }
  return error instanceof Error ? error.message : String(error)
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

/**
 * Two states of a page hold every renderer-bound call on it (Runtime, DOM,
 * Accessibility, input, screenshots), and the awaitPromise ones have no
 * request timeout:
 * - a JavaScript dialog, until it is answered;
 * - a main-frame navigation the server has not answered yet, until it does
 *   (a server that never answers holds them forever).
 * A third state holds them too, and nothing reports it: a main thread kept
 * busy by a long-running script (or a navigation that started before the
 * agent attached). Calls without awaitPromise then wait out the 60 s CDP
 * request timeout one after another; `find` ran 120 s into an error that way.
 * The guard notices it with a cheap probe (Runtime.evaluate of `0`) once a
 * call has run for busyProbeAfterMs, and treats a probe left unanswered for
 * busyGraceMs as a held page.
 * Tools that know about these return on their own (wait, evaluate, act,
 * navigate...). For every other page tool, executeTool hands the call back to
 * the agent once the page has been held that way for the grace period, with
 * what is going on, so the agent can answer the dialog or decide what to do
 * about the slow server or the busy page instead of the call hanging.
 */
export const pageHoldGuard = {
  dialogGraceMs: 2_000,
  navigationGraceMs: 15_000,
  busyProbeAfterMs: 5_000,
  busyGraceMs: 20_000,
}

/** Tools a dialog never blocks: `dialog` answers it. */
const DIALOG_GUARD_EXEMPT: ReadonlySet<string> = new Set(['dialog'])

/** Tools that work on a page whose server has not answered yet. */
const NAVIGATION_GUARD_EXEMPT: ReadonlySet<string> = new Set([
  'dialog',
  'navigate',
  'tabs',
  'windows',
  'tab_groups',
  'downloads',
])

/**
 * Tools that wait for a slow server themselves once they have clicked. A
 * download link is a navigation until the server answers with the file, and
 * handing the call back would lose the file and click again on the repeat.
 * Only a navigation from before the call holds them.
 */
const OWN_NAVIGATION_EXEMPT: ReadonlySet<string> = new Set(['download'])

/**
 * Tools whose own work may keep the page's main thread busy on purpose (the
 * agent's script, a site's WebMCP tool, a performance trace).
 */
const BUSY_GUARD_EXEMPT: ReadonlySet<string> = new Set([
  ...NAVIGATION_GUARD_EXEMPT,
  'evaluate',
  'webmcp',
  'performance',
])

type PageHold =
  | { kind: 'dialog'; dialog: PendingDialog }
  | { kind: 'navigation'; navigation: PendingNavigation }
  | { kind: 'busy'; silentMs: number }

/**
 * Probes `pageId`'s main thread with Runtime.evaluate("0"), one probe at a
 * time, from `probeAfterMs` on. `silentFor()` is how long the probe in flight
 * has gone unanswered (0 when none is). A probe that fails (tab closed or
 * crashed) does not count: the call's own work reports that.
 */
function busyProbe(
  session: BrowserSession,
  pageId: number,
  startedAt: number,
): { silentFor: (now: number) => number } {
  let sentAt: number | undefined
  return {
    silentFor: (now) => {
      if (sentAt !== undefined) return now - sentAt
      if (now - startedAt < pageHoldGuard.busyProbeAfterMs) return 0
      const page = session.pages.getAttachedSession?.(pageId)
      if (!page?.Runtime) return 0
      const probeSentAt = now
      sentAt = probeSentAt
      const settle = () => {
        if (sentAt === probeSentAt) sentAt = undefined
      }
      page.Runtime.evaluate({ expression: '0', returnByValue: true }).then(
        settle,
        settle,
      )
      return 0
    },
  }
}

/**
 * Resolves once `pageId` has had a dialog open for the dialog grace period,
 * or a navigation waiting on its server for the navigation grace period
 * (both counted from when this call first saw them). A dialog answered or a
 * server that answered in time does not count.
 */
function watchPageHold(
  session: BrowserSession,
  pageId: number,
  watch: { navigation: boolean; ownNavigation: boolean; busy: boolean },
): { held: Promise<PageHold>; dispose: () => void } {
  const tracker = pageUiOf(session)
  if (!tracker) return { held: new Promise(() => {}), dispose: () => {} }
  const { dialogGraceMs, navigationGraceMs, busyGraceMs } = pageHoldGuard
  const startedAt = Date.now()
  const busy = watch.busy ? busyProbe(session, pageId, startedAt) : undefined
  let dialogSeenAt: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const held = new Promise<PageHold>((resolve) => {
    const check = () => {
      const now = Date.now()
      const dialog = tracker.pendingDialog(pageId)
      dialogSeenAt = dialog ? (dialogSeenAt ?? now) : undefined
      if (dialog && now - (dialogSeenAt ?? now) >= dialogGraceMs) {
        resolve({ kind: 'dialog', dialog })
        return
      }
      const navigation = watch.navigation
        ? tracker.pendingNavigation?.(pageId)
        : undefined
      if (
        navigation &&
        (watch.ownNavigation || navigation.startedAt < startedAt) &&
        now - Math.max(startedAt, navigation.startedAt) >= navigationGraceMs
      ) {
        resolve({ kind: 'navigation', navigation })
        return
      }
      // A dialog or a pending navigation explains the silence better.
      if (dialog || navigation || !busy) return
      const silentMs = busy.silentFor(now)
      if (silentMs >= busyGraceMs) resolve({ kind: 'busy', silentMs })
    }
    check()
    timer = setInterval(
      check,
      Math.max(
        10,
        Math.min(250, dialogGraceMs, navigationGraceMs, busyGraceMs),
      ),
    )
  })
  return {
    held,
    dispose: () => clearInterval(timer),
  }
}

/**
 * What a page hold interrupted: work that only reads the page, work that may
 * change it (a click, a form), or only the readback (snapshot, diff) that
 * follows work already done.
 */
type HeldStage = 'reading' | 'acting' | 'readback'

/** Advice for a call whose work is done, so that nobody does it twice. */
const READBACK_HELD =
  'The result above is final; only the look at the page after it is missing. Do not send this call again, that would do it a second time'

function pageHoldResult(
  toolName: string,
  pageId: number,
  hold: PageHold,
  stage: HeldStage,
  startedAt: number,
  workKept = true,
): ToolResult {
  if (hold.kind === 'dialog') {
    const { dialog } = hold
    const paused = `${toolName}: page ${pageId} opened a dialog and is paused until it is answered`
    return textResult(
      stage === 'readback'
        ? `${paused}. ${READBACK_HELD}. ${formatDialogNote(dialog)} Then check the page with snapshot.`
        : `${paused}, so this call returned without finishing. ${formatDialogNote(dialog)} Then check the page and repeat the call if it still needs doing.`,
      {
        page: pageId,
        dialogOpen: true,
        dialog: { type: dialog.type, message: dialog.message.slice(0, 300) },
      },
    )
  }
  const freshTab = `close the tab (tabs action="close" page=${pageId}) and open the address again in a new tab (tabs action="new" url="..."), or go to a different site`
  if (hold.kind === 'busy') {
    const silentS = Math.round(hold.silentMs / 1000)
    const silent = `${toolName}: page ${pageId} has not responded for ${silentS} s: its main thread is busy (a long-running script, a very heavy page, or a load that started before the agent attached), and the browser holds every read of the page until it frees up.`
    return textResult(
      stage === 'readback'
        ? `${silent} ${READBACK_HELD}: check the page with snapshot, or ${freshTab}, if it stays stuck.`
        : workKept
          ? `${silent} This call checked in while its work keeps running: repeat the same call to wait for its result (it picks up where this one left off), or ${freshTab}, if it stays stuck.`
          : `${silent} This call stopped its work and returned without finishing: repeat the same call to start it again, or ${freshTab}, if it stays stuck.`,
      { page: pageId, unresponsive: true, silentMs: hold.silentMs },
    )
  }
  const { navigation } = hold
  const waitedS = Math.round((Date.now() - navigation.startedAt) / 1000)
  const waiting = `${toolName}: page ${pageId} is navigating to ${quotePageText(navigation.url)} and that server has not answered for ${waitedS} s; the browser holds every read of the page until it does`
  const lookFirst = `check the page with snapshot, which waits for the server, or ${freshTab}, if the site is down`
  // A click on a form's button is itself what the server is answering: sent
  // again, the form goes out twice.
  const advice = {
    reading: `${waiting}, so this call returned without finishing. Repeat the call to keep waiting, or ${freshTab}, if the site is down.`,
    acting:
      navigation.startedAt >= startedAt
        ? `${waiting}. The page started going there during this call, so its input was most likely sent and caused it. Do not send this call again, that could do it a second time: ${lookFirst}.`
        : `${waiting}, so this call returned without finishing, and its input may or may not have reached the page. Before you send it again, ${lookFirst}.`,
    readback: `${waiting}. ${READBACK_HELD}: ${lookFirst}.`,
  }
  return textResult(advice[stage], {
    page: pageId,
    awaitingServer: true,
    url: navigation.url,
    waitedMs: Date.now() - navigation.startedAt,
  })
}

/** A signal that aborts with `parent`, or when the caller stops the work itself. */
function childSignal(parent: AbortSignal | undefined): {
  signal: AbortSignal
  abort: (reason: Error) => void
  dispose: () => void
} {
  const controller = new AbortController()
  const follow = () => controller.abort(parent?.reason)
  if (parent?.aborted) follow()
  else parent?.addEventListener('abort', follow, { once: true })
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    dispose: () => parent?.removeEventListener('abort', follow),
  }
}

/** How raceHold may keep work that a busy page held (see parked-work.ts). */
interface Parking<T> {
  /** Parked work of an earlier identical call, to attach to instead. */
  resumed?: StartedWork<T>
  /** Keeps work the busy-page check-in handed back running for a repeat. */
  park: (work: StartedWork<T>) => void
}

/**
 * Runs work on one page under the page-hold guard, handing back `held`
 * instead once the page is held. Tools that read several pages use this per
 * page so one held tab does not hold back the others.
 */
export async function racePageHold<T>(
  toolName: string,
  page: number,
  ctx: Pick<ToolContext, 'session' | 'signal'>,
  work: (signal: AbortSignal) => Promise<T>,
  stage: HeldStage = 'reading',
): Promise<{ value: T } | { held: ToolResult }> {
  const startedAt = Date.now()
  const own = childSignal(ctx.signal)
  const hold = watchPageHold(ctx.session, page, {
    navigation: true,
    ownNavigation: true,
    busy: !BUSY_GUARD_EXEMPT.has(toolName),
  })
  try {
    const running = work(own.signal)
    const outcome = await abortable(
      Promise.race([
        running.then((value) => ({ value })),
        hold.held.then((held) => ({ held })),
      ]),
      ctx.signal,
    )
    if ('value' in outcome) return outcome
    const stop = new Error('The page is held; the call returned.')
    stop.name = 'AbortError'
    own.abort(stop)
    running.catch(() => {})
    return {
      held: withTabId(
        ctx,
        page,
        pageHoldResult(toolName, page, outcome.held, stage, startedAt, false),
      ),
    }
  } finally {
    hold.dispose()
    own.dispose()
  }
}

/**
 * Runs `work`, handing back `held` instead once the page is held by a dialog,
 * an unanswered navigation or a busy main thread for the grace period (see
 * pageHoldGuard). With `parking`, work handed back for a busy page keeps
 * running for the repeat call instead of being stopped.
 */
async function raceHold<T>(
  def: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  work: (signal: AbortSignal) => Promise<T>,
  parking?: Parking<T>,
  stage: HeldStage = drivesPage(def, args) ? 'acting' : 'reading',
): Promise<{ value: T } | { held: ToolResult }> {
  const page =
    typeof args.page === 'number' &&
    !DIALOG_GUARD_EXEMPT.has(def.name) &&
    // It never looks into the page, whose dialogs are the other agent's.
    !(def.name === 'wait' && args.for === 'free')
      ? args.page
      : undefined
  const startedAt = Date.now()
  const own = parking?.resumed ? undefined : childSignal(ctx.signal)
  const watchNavigation =
    !NAVIGATION_GUARD_EXEMPT.has(def.name) &&
    !(def.name === 'wait' && (args.for ?? 'time') === 'time')
  const hold =
    page === undefined
      ? undefined
      : watchPageHold(ctx.session, page, {
          navigation: watchNavigation,
          ownNavigation: !OWN_NAVIGATION_EXEMPT.has(def.name),
          busy: watchNavigation && !BUSY_GUARD_EXEMPT.has(def.name),
        })
  let started: StartedWork<T> | undefined = parking?.resumed
  // Stop on a call attached to parked work ends that work too.
  const stopResumed = () => started?.abort(abortReason(ctx.signal))
  if (parking?.resumed) {
    ctx.signal?.addEventListener('abort', stopResumed, { once: true })
  }
  try {
    started ??= {
      running: work((own as { signal: AbortSignal }).signal),
      abort: (own as { abort: (reason: Error) => void }).abort,
    }
    const { running } = started
    const done = running.then((value) => ({ value }))
    if (!hold || page === undefined) return await abortable(done, ctx.signal)
    const outcome = await abortable(
      Promise.race([done, hold.held.then((held) => ({ hold: held }))]),
      ctx.signal,
    )
    if ('value' in outcome) return outcome
    if (outcome.hold.kind === 'busy' && parking) {
      // A busy page may only be slow: keep the work for the repeat.
      parking.park(started)
    } else {
      // The work cannot move until the page is free; stop it so it does not
      // carry on unseen later.
      const stop = new Error('The page is held; the call returned.')
      stop.name = 'AbortError'
      started.abort(stop)
      running.catch(() => {})
    }
    return {
      held: withTabId(
        ctx,
        page,
        pageHoldResult(def.name, page, outcome.hold, stage, startedAt),
      ),
    }
  } finally {
    hold?.dispose()
    own?.dispose()
    ctx.signal?.removeEventListener('abort', stopResumed)
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('The call was stopped.')
  error.name = 'AbortError'
  return error
}

/** Runs `work`, which may change the page, telling the store when it does. */
async function notingChange<T>(
  store: ParkedWorkStore | undefined,
  pageId: number | undefined,
  work: () => Promise<T>,
): Promise<T> {
  store?.noteChange(pageId)
  try {
    return await work()
  } finally {
    store?.noteChange(pageId)
  }
}

/** Says that this result is the earlier call's, so nobody counts it twice. */
function earlierOutcome(result: ToolResult | undefined): ToolResult {
  const note = textResult(
    'This is the outcome of the same call sent earlier, which was handed back while the page was busy. The repeat did not run it again: to do it a second time, send the call once more.',
  )
  return result
    ? { ...result, content: [...result.content, ...note.content] }
    : note
}

/**
 * Runs the handler under raceHold. A call the busy-page check-in handed back
 * is parked with its response; repeating it (same page, tool, caller and
 * args) attaches to that work and its response instead of starting over.
 */
async function runHandler(
  def: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  responseRef: { current: ToolResponse },
): Promise<{ result: ToolResult | undefined } | { held: ToolResult }> {
  const pageId = typeof args.page === 'number' ? args.page : undefined
  const acts = drivesPage(def, args)
  const store = ctx.session ? parkedWorkOf(ctx.session) : undefined
  const key =
    pageId === undefined
      ? undefined
      : parkKey(def.name, pageId, ctx.caller?.id, args)
  const version = pageId === undefined ? 0 : (store?.version(pageId) ?? 0)
  let resumed =
    key === undefined
      ? undefined
      : store?.take<ToolResult | undefined, ToolResponse>(key)
  if (resumed && !acts && resumed.version !== version) {
    // Read before another call changed the page: look again instead.
    resumed.work.abort(abortError('The page was changed since.'))
    resumed = undefined
  }
  if (resumed) responseRef.current = resumed.extra
  const response = responseRef.current
  const run = (signal: AbortSignal) =>
    def.handler(args, { ...ctx, signal }, response)
  try {
    const outcome = await raceHold(
      def,
      args,
      ctx,
      (signal) =>
        acts ? notingChange(store, pageId, () => run(signal)) : run(signal),
      key === undefined || pageId === undefined
        ? undefined
        : {
            ...(resumed && { resumed: resumed.work }),
            park: (work) =>
              store?.put(
                key,
                pageId,
                {
                  work,
                  extra: response,
                  version: resumed?.version ?? version,
                },
                acts,
                ctx.stopSignal,
              ),
          },
    )
    if ('held' in outcome) return outcome
    const { value } = outcome
    return { result: resumed && acts ? earlierOutcome(value) : value }
  } catch (error) {
    if (!resumed || !acts || ctx.signal?.aborted || !isAbortError(error)) {
      throw error
    }
    return {
      held: textResult(
        `${def.name}: the same call sent earlier was stopped when page ${pageId} navigated or closed. It may have gone through before that, and may be what made the page navigate, so it was not run again. Check the page with snapshot, and send the call once more only if it still needs doing.`,
      ),
    }
  }
}

/** Tools whose results carry the WebMCP catalog announcement (webmcp.ts). */
const ANNOUNCES_WEBMCP = new Set(['navigate', 'snapshot'])

async function appendWebMcpNotice(
  def: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  response: ToolResponse,
): Promise<void> {
  if (!ANNOUNCES_WEBMCP.has(def.name) || typeof args.page !== 'number') return
  // Loaded lazily: webmcp.ts itself depends on this module.
  const { webMcpCatalogNotice } = await import('./webmcp')
  const notice = await webMcpCatalogNotice(ctx.session, args.page, ctx.signal)
  if (notice) response.appendResult(textResult(notice))
}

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
  const { session, caller } = ctx
  const hidden =
    args.page !== undefined ||
    args.pages !== undefined ||
    args.close_pages !== undefined
      ? await hiddenPageNamed(ctx, args)
      : undefined
  if (hidden !== undefined) {
    return errorResult(
      `${def.name}: unknown page ${hidden}. Use the tabs tool to list pages.`,
    )
  }
  if (!caller) return await runGated(def, args, ctx)
  if (typeof args.page === 'number' && drivesPage(def, args)) {
    const refusal = await checkTabDrive(session, caller, args.page)
    if (refusal) return errorResult(`${def.name}: ${refusal}`)
  }
  noteTabUse(session, caller, args)
  const claimPopups = await watchOwnPopups(session, caller, def.name, args)
  const call = {
    tool: def.name,
    page: args.page,
    drives: drivesPage(def, args),
    startedAt: Date.now(),
  }
  try {
    const result = await runGated(def, args, {
      ...ctx,
      session: claimingSession(session, caller),
    }).catch(async (error) => {
      await answerLeaveDialogsOf(session, caller, call)
      throw error
    })
    const notes = await answerLeaveDialogsOf(session, caller, call)
    return notes.length === 0
      ? result
      : {
          ...result,
          content: [...result.content, ...textResult(notes.join('\n')).content],
        }
  } finally {
    // Again now: the call itself may have been a long one.
    noteTabUse(session, caller, args)
    await claimPopups?.()
  }
}

/** Runs a call the tab rules let through, asking the user first if need be. */
async function runGated(
  def: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const needsLookup =
    (def.name === 'tab_groups' &&
      args.action !== 'list' &&
      typeof args.groupId === 'string') ||
    (def.name === 'windows' && args.action === 'close')
  const midSolve =
    handoffBlocksCall(ctx.session, def.name, args, ctx.caller?.id) ??
    (needsLookup
      ? await abortable(
          handoffBlocksCallAsync(ctx.session, def.name, args, ctx.caller?.id),
          ctx.signal,
        )
      : null)
  throwIfAborted(ctx.signal)
  if (midSolve) return errorResult(`${def.name}: ${midSolve}`)
  if (!ctx.pageGate) {
    noteOutputSource(UNCHECKED_SOURCE)
    return await runTool(def, args, ctx)
  }

  const gated = new GatedCall(ctx.pageGate, def, args, ctx)
  try {
    await gated.begin()
    return await runTool(
      def,
      args,
      { ...ctx, session: gated.session, innerSession: ctx.session },
      gated,
    )
  } catch (error) {
    if (!(error instanceof PageGateRefusal)) throw error
    return errorResult(`${def.name}: ${error.message}`)
  } finally {
    await gated.dispose()
  }
}

/** Runs an admitted call and builds its reply. */
async function runTool(
  def: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  gated?: GatedCall,
): Promise<ToolResult> {
  // A repeat of a parked call carries on with that call's response.
  const responseRef = { current: new ToolResponse() }
  let response = responseRef.current
  // Text of the failure, when the call failed, for the recovery step below.
  let failure: string | undefined
  try {
    const outcome = await runHandler(def, args, ctx, responseRef)
    const refusal = await gated?.settle()
    if (refusal) throw new PageGateRefusal(refusal)
    if ('held' in outcome) return outcome.held
    response = responseRef.current
    const { result } = outcome
    if (result) response.appendResult(result)
    if (result?.isError) failure = resultText(result)
    if (result && !result.isError) {
      await appendWebMcpNotice(def, args, ctx, response)
    }
    throwIfAborted(ctx.signal)
  } catch (err) {
    if (ctx.signal?.aborted || isAbortError(err)) throw err
    if (err instanceof PageGateRefusal) throw err
    // A failed call may have left its page there too.
    const refusal = await gated?.settle()
    if (refusal) throw new PageGateRefusal(refusal)
    response = responseRef.current
    failure = `${def.name} failed: ${errorMessage(err, ctx.fullAccess)}`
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
  for (const note of gated?.notes ?? []) {
    response.text(`The user allowed it and added a note: ${note}`)
  }
  for (const remark of gated?.remarks ?? []) response.text(remark)
  // The auto-included snapshot or diff reads the page too.
  const built = await raceHold(
    def,
    args,
    ctx,
    () => response.buildForSession(ctx.session),
    undefined,
    'readback',
  )
  // The page may have moved on while that was read.
  const moved = await gated?.recheck()
  if (moved) throw new PageGateRefusal(moved)
  throwIfAborted(ctx.signal)
  if ('held' in built) {
    // Keep what the call did; say why the page readback is missing.
    const done = response.toResult()
    return {
      ...built.held,
      content: [...done.content, ...built.held.content],
      ...(done.isError && { isError: true }),
      ...(done.structuredContent !== undefined && {
        structuredContent: done.structuredContent,
      }),
    }
  }
  const result = built.value

  const pageId = args.page
  return typeof pageId === 'number' ? withTabId(ctx, pageId, result) : result
}

function withTabId(
  ctx: Pick<ToolContext, 'session'>,
  pageId: number,
  result: ToolResult,
): ToolResult {
  const tabId = (
    ctx.session.pages as { getTabId?: (pageId: number) => number | undefined }
  ).getTabId?.(pageId)
  if (tabId !== undefined) {
    result.metadata = { ...result.metadata, tabId }
  }
  return result
}
