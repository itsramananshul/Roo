import type { ChallengeDetection, ChallengeProvider } from './challenge'
import { siteOf } from './site'

/**
 * Solver state for human-verification hand-offs.
 *
 * Roo never solves a CAPTCHA itself: the agent hands the tab to the user
 * (`ask_user` kind "takeover"), and the user is the solver. While they work,
 * the agent must not navigate, reload or close that tab, or the challenge
 * (and the user's progress on it) is thrown away. This registry records the
 * hand-off per page so snapshot/read can report the solver state and the
 * tool framework can refuse navigation mid-solve:
 *
 *   solving     handed to the user, not answered yet
 *   solved      the user finished and the challenge is gone
 *   unsolved    the user finished but the challenge is still showing
 */

export type SolverState = 'solving' | 'solved' | 'unsolved'

/** What the user is solving on the page: a known check, or another takeover step. */
export type HandoffProvider = ChallengeProvider | 'takeover'

export interface ChallengeHandoff {
  pageId: number
  provider: HandoffProvider
  state: SolverState
  since: number
  /** Whose question the user is answering, when known. */
  callerId?: string
  /** The user answered; the page is theirs to use while the answer is collected. */
  answered?: boolean
}

const registries = new WeakMap<object, Map<number, ChallengeHandoff>>()
const unpublishers = new WeakMap<ChallengeHandoff, () => void>()

function stopWatchingNavigation(handoff: ChallengeHandoff | undefined): void {
  if (!handoff) return
  const stop = unpublishers.get(handoff)
  if (!stop) return
  unpublishers.delete(handoff)
  try {
    stop()
  } catch {
    // The page session may already be gone.
  }
}

interface NavigationWatchSession {
  onPageSessionEvent?: (
    pageId: number,
    method: string,
    handler: (params: unknown) => void,
  ) => (() => void) | null
}

function watchNavigation(
  session: object,
  pageId: number,
  handoff: ChallengeHandoff,
): void {
  const subscribe = (session as NavigationWatchSession).onPageSessionEvent
  if (typeof subscribe !== 'function') return
  try {
    const stop = subscribe.call(
      session,
      pageId,
      'Page.frameNavigated',
      (params) => {
        const frame = (params as { frame?: { parentId?: string } } | undefined)
          ?.frame
        // Sub-frame loads keep the page; a new document loses the old solve.
        if (frame?.parentId) return
        if (registryFor(session).get(pageId) !== handoff) return
        // A login moves through several pages (user name, then password): the
        // tab stays the user's until they answer or the question closes.
        if (handoff.state === 'solving' && !handoff.answered) return
        abandonChallengeHandoff(session, pageId)
      },
    )
    if (typeof stop === 'function') unpublishers.set(handoff, stop)
  } catch {
    // Without page events (tests, a closed page) the hand-off still holds.
  }
}

function registryFor(session: object): Map<number, ChallengeHandoff> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  let registry = registries.get(key)
  if (!registry) {
    registry = new Map()
    registries.set(key, registry)
  }
  return registry
}

export function beginChallengeHandoff(
  session: object,
  pageId: number,
  detection: { provider: HandoffProvider },
  now = Date.now(),
  callerId?: string,
): ChallengeHandoff {
  const registry = registryFor(session)
  stopWatchingNavigation(registry.get(pageId))
  const handoff: ChallengeHandoff = {
    pageId,
    provider: detection.provider,
    state: 'solving',
    since: now,
    ...(callerId !== undefined && { callerId }),
  }
  registry.set(pageId, handoff)
  watchNavigation(session, pageId, handoff)
  return handoff
}

/** The browser gave the tab a new id; the user is still working in it. */
export function moveChallengeHandoff(
  session: object,
  fromPageId: number,
  toPageId: number,
): void {
  const registry = registryFor(session)
  const handoff = registry.get(fromPageId)
  if (!handoff) return
  stopWatchingNavigation(handoff)
  registry.delete(fromPageId)
  handoff.pageId = toPageId
  registry.set(toPageId, handoff)
  watchNavigation(session, toPageId, handoff)
}

/** The user answered: no one is waiting on the page any more. */
export function markChallengeHandoffAnswered(
  session: object,
  pageId: number,
): void {
  const handoff = registryFor(session).get(pageId)
  if (handoff?.state === 'solving') handoff.answered = true
}

/** Records how a finished hand-off ended, from a fresh probe of the page. */
export function settleChallengeHandoff(
  session: object,
  pageId: number,
  stillShowing: ChallengeDetection | null,
): ChallengeHandoff | undefined {
  const handoff = registryFor(session).get(pageId)
  if (!handoff) return undefined
  handoff.state = stillShowing ? 'unsolved' : 'solved'
  if (stillShowing) handoff.provider = stillShowing.provider
  // A moved tab could not be watched before Roo was connected to it again.
  if (!unpublishers.has(handoff)) watchNavigation(session, pageId, handoff)
  return handoff
}

/** The user withdrew or the run stopped: no one is solving any more. */
export function abandonChallengeHandoff(session: object, pageId: number): void {
  const registry = registryFor(session)
  stopWatchingNavigation(registry.get(pageId))
  registry.delete(pageId)
}

export function challengeHandoffOf(
  session: object,
  pageId: number,
): ChallengeHandoff | undefined {
  return registryFor(session).get(pageId)
}

/** A page the user was asked to do a step on, and answered about. */
interface AskedPage {
  pageId: number
  /** The step may have started on one site and ended on another (a login). */
  hosts: Set<string>
  /** The user could not get past it, so another tab of the site is no help. */
  failed: boolean
  /** What the page wanted from the user, as `PageStep.key`. */
  step?: string
  /** That is what it still wanted when the user was done with it. */
  isLeft: boolean
  /** The user could not sign in, which goes for every step of that sign-in. */
  isSignInDeclined: boolean
}

/**
 * What each caller's run has already asked the user to do in the browser.
 * Kept apart from the hand-off, which ends when the tab loads another page:
 * a reload that shows the same check again must not send the user back to it.
 */
const askedPages = new WeakMap<object, Map<string, AskedPage[]>>()

function askedBy(session: object): Map<string, AskedPage[]> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  let asked = askedPages.get(key)
  if (!asked) {
    asked = new Map()
    askedPages.set(key, asked)
  }
  return asked
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** The user answered a takeover of this page, with Done or that they can't. */
export function noteUserAsked(
  session: object,
  callerId: string | undefined,
  pageId: number,
  urls: ReadonlyArray<string | undefined>,
  failed: boolean,
  step?: { key: string; isSignIn: boolean },
): void {
  const asked = askedBy(session)
  const mine = asked.get(callerId ?? '') ?? []
  asked.set(callerId ?? '', mine)
  mine.push({
    pageId,
    hosts: new Set(urls.map(hostOf)),
    failed,
    isLeft: failed,
    isSignInDeclined: failed && step?.isSignIn === true,
    ...(step !== undefined && { step: step.key }),
  })
}

/** Where the page stands after Done, and whether the check is still there. */
export function noteAskedOutcome(
  session: object,
  callerId: string | undefined,
  pageId: number,
  url: string | undefined,
  failed: boolean,
  step?: string,
): void {
  const entry = askedBy(session)
    .get(callerId ?? '')
    ?.findLast((page) => page.pageId === pageId)
  if (!entry) return
  entry.hosts.add(hostOf(url))
  entry.failed = failed
  entry.isLeft = step !== undefined && step === entry.step
}

/**
 * Whether the user was already at this very step in this run and it is still
 * there. The next step of a sign-in, or a new check, is another matter, unless
 * the user could not sign in at all.
 */
export function wasStepLeft(
  session: object,
  callerId: string | undefined,
  url: string | undefined,
  pageId: number,
  step: { key: string; isSignIn: boolean },
): boolean {
  const host = hostOf(url)
  const site = siteOf(`https://${host}`)
  return (askedBy(session).get(callerId ?? '') ?? []).some(
    (page) =>
      (page.isLeft &&
        page.step === step.key &&
        (host === '' ? page.pageId === pageId : page.hosts.has(host))) ||
      (page.isSignInDeclined &&
        step.isSignIn &&
        site !== undefined &&
        [...page.hosts].some((host) => siteOf(`https://${host}`) === site)),
  )
}

/**
 * Whether this run already had the user at this page. Without `pageId` any
 * page of the site counts.
 */
export function wasUserAsked(
  session: object,
  callerId: string | undefined,
  url: string | undefined,
  pageId?: number,
): boolean {
  const host = hostOf(url)
  return (askedBy(session).get(callerId ?? '') ?? []).some((page) => {
    if (!page.hosts.has(host)) return false
    if (page.pageId === pageId) return true
    return host !== '' && (pageId === undefined || page.failed)
  })
}

/** The run is over: the next one may ask again. */
export function forgetUserAsked(session: object, callerId: string): void {
  askedBy(session).delete(callerId)
}

interface HandoffLookupSession {
  pages?: {
    getInfo?: (
      pageId: number,
    ) => { groupId?: string; windowId?: number } | undefined
    list?: () => Promise<
      Array<{ pageId: number; tabId: number; windowId?: number }>
    >
    resolveTabIds?: (tabIds: number[]) => Promise<Map<number, number>>
  }
  cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown>
}

function isForAnother(
  handoff: ChallengeHandoff,
  callerId: string | undefined,
): boolean {
  return handoff.callerId !== undefined && handoff.callerId !== callerId
}

/**
 * Why `callerId` must keep away from the page while the user is at work on it,
 * else null. Only the chat that asked can wait for the answer.
 */
export function pageHandoffRefusal(
  session: object,
  pageId: number,
  callerId?: string,
): string | null {
  const handoff = challengeHandoffOf(session, pageId)
  if (handoff?.state !== 'solving' || handoff.answered) return null
  const doing =
    handoff.provider === 'takeover'
      ? `working on page ${pageId}`
      : `solving a ${handoff.provider} check on page ${pageId}`
  if (isForAnother(handoff, callerId)) {
    return `the user is ${doing} right now for another chat (solver state: solving). Leave that page alone and do not wait for it: go on in your own pages.`
  }
  return `the user is ${doing} right now (solver state: solving). Acting on, navigating, reloading or closing this tab would throw their progress away. Wait for their answer (ask_user_wait) and continue on this page afterwards.`
}

/** Tools whose call with a page id always changes that page. */
const PAGE_ACTING_TOOLS = new Set([
  'act',
  'consent_dismiss',
  'download',
  'drop',
  'evaluate',
  'fill_from_document',
  'totp_fill',
  'upload',
  'video',
])

/** Actions of page tools that only read the page. */
const READ_ONLY_ACTIONS: Record<string, ReadonlySet<string>> = {
  clipboard: new Set(['read']),
  computer: new Set(['screenshot', 'zoom', 'wait']),
  console: new Set(['read', 'clear', 'logpoints']),
  cookies: new Set(['list']),
  dialog: new Set(['list']),
  emulate: new Set(['status']),
  file_chooser: new Set(['status']),
  webmcp: new Set(['list']),
}

function pageArg(args: Record<string, unknown>): number[] {
  return typeof args.page === 'number' ? [args.page] : []
}

function numericPages(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((id): id is number => typeof id === 'number')
    : []
}

/** Pages the user is at work on for an agent right now, such as signing in. */
export function solvingPageIds(session: object): number[] {
  return [...registryFor(session).entries()]
    .filter(([, handoff]) => handoff.state === 'solving' && !handoff.answered)
    .map(([pageId]) => pageId)
}

function registeredPagesIn(
  session: object,
  field: 'groupId' | 'windowId',
  value: string | number,
): number[] {
  const pages = (session as HandoffLookupSession).pages
  return [...registryFor(session).keys()].filter(
    (pageId) => pages?.getInfo?.(pageId)?.[field] === value,
  )
}

/** Pages a call would take away from the user who is solving a check on them. */
function targetPageIds(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
): number[] {
  const page = pageArg(args)
  const ids = numericPages(args.pages)
  switch (toolName) {
    case 'navigate':
    case 'http_auth':
      return page
    case 'performance':
      return args.action === 'trace' ? page : []
    case 'network_route':
      return ['list', 'clear', 'remove'].includes(String(args.action))
        ? []
        : page
    case 'popups':
      return args.action === 'close' ? page : []
    case 'clipboard':
    case 'computer':
    case 'console':
    case 'cookies':
    case 'dialog':
    case 'emulate':
    case 'file_chooser':
    case 'webmcp':
      return READ_ONLY_ACTIONS[toolName]?.has(String(args.action)) ? [] : page
    case 'tabs':
      return args.action === 'close' ? [...new Set([...page, ...ids])] : []
    case 'web_read':
      // Dismissing a consent banner clicks on the page; a plain read does not.
      return args.dismissConsent === false ? [] : page
    case 'point':
      // Asking the user to point puts a picker over the page and takes its clicks.
      return args.action === 'cancel' ? [] : page
    case 'tab_groups': {
      if (args.action === 'list') return []
      const inGroup =
        typeof args.groupId === 'string'
          ? registeredPagesIn(session, 'groupId', args.groupId)
          : []
      return [...new Set([...ids, ...inGroup])]
    }
    case 'windows':
      return args.action === 'close' && typeof args.windowId === 'number'
        ? registeredPagesIn(session, 'windowId', args.windowId)
        : []
    default:
      return PAGE_ACTING_TOOLS.has(toolName) ? page : []
  }
}

/** A refusal while the user is solving a challenge on this page, else null. */
export function handoffBlocksCall(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
  callerId?: string,
): string | null {
  for (const pageId of targetPageIds(session, toolName, args)) {
    const refusal = pageHandoffRefusal(session, pageId, callerId)
    if (refusal) return refusal
  }
  return null
}

/**
 * Like handoffBlocksCall, also looking up the pages a tab group or window
 * holds when the cached page info does not say.
 */
export async function handoffBlocksCallAsync(
  session: object,
  toolName: string,
  args: Record<string, unknown>,
  callerId?: string,
): Promise<string | null> {
  const direct = handoffBlocksCall(session, toolName, args, callerId)
  if (direct) return direct
  const known = registries.get(
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
      session,
  )
  if (!known?.size) return null
  const lookup = session as HandoffLookupSession
  const pages = lookup.pages
  if (!pages) return null
  try {
    if (
      toolName === 'tab_groups' &&
      args.action !== 'list' &&
      typeof args.groupId === 'string' &&
      typeof lookup.cdp === 'function' &&
      typeof pages.resolveTabIds === 'function'
    ) {
      const result = (await lookup.cdp('Browser.getTabGroups')) as {
        groups?: Array<{ groupId: string; tabIds: number[] }>
      }
      const group = result?.groups?.find((g) => g.groupId === args.groupId)
      if (!group) return null
      for (const pageId of (await pages.resolveTabIds(group.tabIds)).values()) {
        const refusal = pageHandoffRefusal(session, pageId, callerId)
        if (refusal) return refusal
      }
    }
    if (
      toolName === 'windows' &&
      args.action === 'close' &&
      typeof args.windowId === 'number' &&
      typeof pages.list === 'function'
    ) {
      for (const page of await pages.list()) {
        if (page.windowId !== args.windowId) continue
        const refusal = pageHandoffRefusal(session, page.pageId, callerId)
        if (refusal) return refusal
      }
    }
  } catch {
    const solving = solvingPageIds(session)
    if (solving.length > 0) {
      return `could not check whether this close would affect page ${solving.join(', ')}, where the user is solving a check right now (solver state: solving). Wait for their answer (ask_user_wait) and continue afterwards.`
    }
    return null
  }
  return null
}

/** Line for snapshot/read notes describing the solver state. */
export function describeSolverState(
  handoff: ChallengeHandoff | undefined,
  now = Date.now(),
  callerId?: string,
): string | null {
  if (!handoff) return null
  if (handoff.state === 'solving' && handoff.answered) return null
  const seconds = Math.max(0, Math.round((now - handoff.since) / 1000))
  switch (handoff.state) {
    case 'solving':
      if (isForAnother(handoff, callerId)) {
        return `Solver state: solving (handed to the user ${seconds}s ago for another chat). Leave this page alone and go on in your own pages.`
      }
      return `Solver state: solving (handed to the user ${seconds}s ago). Do not navigate, reload or close this tab; wait with ask_user_wait.`
    case 'unsolved':
      return 'Solver state: unsolved. The user finished but the check is still showing. Do not ask for the same thing again; try another way or report it.'
    case 'solved':
      // Without a check nobody knows how the user's step went.
      return handoff.provider === 'takeover' ? null : 'Solver state: solved.'
  }
}
