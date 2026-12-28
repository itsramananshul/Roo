import { forgetInputFocus } from '@roo/browser-core/core/input/focus'
import type { PopupRecord } from '@roo/browser-core/core/page-ui'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { busyTabAdvice, endTabWait, isUsersTab } from './busy-tab'
import type { ToolDefinition } from './framework'
import { pageUiOf } from './page-ui-notes'

/**
 * The browser-tool side of tab ownership (registry: browser-core
 * tab-ownership.ts). executeTool calls in here so every caller with an
 * identity (a conversation run, an ACP CLI, an external MCP session) goes
 * through the same rules:
 *
 *   1. before a page-changing tool runs, the target tab must be the caller's
 *      or handed over by the user;
 *   2. tabs the call opens are claimed for the caller as they are created, and
 *      so are popups its actions open (but not tabs the user opens);
 *   3. a tab the caller drives is kept "live" even in the background.
 */

/** Actions that only read, whatever the tool's annotation says. */
const READING_ACTIONS = new Set(['list', 'status', 'get', 'active', 'audit'])

/**
 * Whether a call of a tool marked read-only runs the agent's own script in
 * the page all the same: a logpoint evaluates its expression there, which can
 * do anything `evaluate` can.
 */
export function runsOwnScript(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return toolName === 'console' && args.action === 'logpoint'
}

/** Whether a call with these args changes the page named by `page`. */
export function drivesPage(
  def: Pick<ToolDefinition, 'name' | 'annotations'>,
  args: Record<string, unknown>,
): boolean {
  if (runsOwnScript(def.name, args)) return true
  if (def.annotations?.readOnlyHint) return false
  // crawl reads the page's URL only; it never touches the page itself.
  if (def.name === 'crawl') return false
  // video reads any tab and drives a player only in its own hidden copy of
  // the page or in a tab it may drive, which it checks itself
  // (video/workspace.ts).
  if (def.name === 'video') return false
  // Showing a tab to the user is not driving it, and closing may use the
  // user's approval instead of a hand-over: tabs checks both itself.
  if (
    def.name === 'tabs' &&
    (args.action === 'show' ||
      args.action === 'focus' ||
      args.action === 'close')
  )
    return false
  if (typeof args.action === 'string' && READING_ACTIONS.has(args.action)) {
    return false
  }
  return true
}

/**
 * Checks (and, for a handed-over tab, records) the caller's right to drive `pageId`. Returns a model-facing refusal, or null when allowed.
 */
export async function checkTabDrive(
  session: BrowserSession,
  caller: TabCaller,
  pageId: number,
): Promise<string | null> {
  const info =
    session.pages.getInfo(pageId) ??
    (await session.pages.list().then(() => session.pages.getInfo(pageId)))
  // Unknown pages fail inside the tool with its usual message; a registry
  // without tab ids (a test double) has nothing to own.
  if (!info || typeof info.tabId !== 'number') return null
  // One the caller's action opened may only just have been listed.
  claimOwnPopups(session, caller)
  const decision = tabOwnershipOf(session).checkDrive(info.tabId, caller)
  if (decision.ok) {
    endTabWait(session, caller.id, pageId)
    // Cached per CDP session, so this is free after the first call; a
    // re-attached session gets the override again.
    await keepTabLive(session, pageId)
    return null
  }
  if (decision.reason === 'other-agent') {
    const busy = busyTabRefusal(session, caller, pageId)
    if (busy) return busy
    return `Page ${pageId} is in use by another agent (${decision.claim.label}). Agents never take each other's tabs: open your own with tabs action="new" (copy the URL from tabs list), or wait until that agent releases it.`
  }
  if (caller.fullAccess) {
    return `Page ${pageId} is not yours to drive right now. Open your own copy with tabs action="new" and its URL from tabs list, then work in that page.`
  }
  const handedOff =
    decision.claim?.mark === 'handoff' && decision.claim.ownerId === caller.id
  return handedOff
    ? `Page ${pageId} was handed off to the user and is theirs now. To keep working, open a new tab with tabs action="new", or ask the user once with ask_user kind "takeover" for this page: when they press Done, it is yours again.`
    : `Page ${pageId} is the user's own tab, which agents do not drive unless the user hands it over (starts the task on it or attaches it to the message). Open your own copy with tabs action="new" and its URL from tabs list, or ask the user (ask_user kind "takeover") to do this step; when they press Done, the page is yours to go on in.`
}

/**
 * Keeps the caller's claims on the pages a call names (`page` or `pages`) from
 * going idle. Pages a `run` script reaches are noted as it reaches them
 * (server browser-tool-dispatch.ts).
 */
export function noteTabUse(
  session: BrowserSession,
  caller: TabCaller,
  args: Record<string, unknown>,
): void {
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const named = Array.isArray(args.pages) ? args.pages : [args.page]
  for (const pageId of named) {
    if (typeof pageId !== 'number') continue
    const tabId = pages?.getInfo?.(pageId)?.tabId
    if (typeof tabId !== 'number') continue
    tabOwnershipOf(session).touch(tabId, caller.id)
  }
}

/**
 * True when `pageId` is a tab another agent is still working in. Callers
 * without an identity (in-process helpers) see nothing as foreign. Used by
 * tools that do not drive a page through `page` (showing, grouping, closing a
 * window) and by listings that should not attribute another run's dialogs,
 * popups or downloads to this caller.
 */
export function pageHeldByOther(
  session: BrowserSession,
  caller: TabCaller | undefined,
  pageId: number,
): boolean {
  if (!caller) return false
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const tabId = pages?.getInfo?.(pageId)?.tabId
  return typeof tabId === 'number' && tabHeldByOther(session, caller, tabId)
}

/** Like pageHeldByOther, for a Chrome tab id. */
export function tabHeldByOther(
  session: BrowserSession,
  caller: TabCaller | undefined,
  tabId: number,
): boolean {
  if (!caller) return false
  return tabOwnershipOf(session).heldByOther(tabId, caller)
}

/**
 * What a Full access agent is told about a tab of the user that another agent
 * works in; undefined when that is not the case.
 */
export function busyTabRefusal(
  session: BrowserSession,
  caller: TabCaller | undefined,
  pageId: number,
): string | undefined {
  const tabId = session.pages.getInfo(pageId)?.tabId
  if (!caller?.fullAccess || typeof tabId !== 'number') return undefined
  const claim = tabOwnershipOf(session).get(tabId)
  if (!claim || !isUsersTab(claim) || !tabHeldByOther(session, caller, tabId))
    return undefined
  return `Page ${pageId} is in use by another agent (${claim.label}), and two agents never work in one tab. Your own copy (tabs action="new" with its URL from tabs list) is fine as long as it does not ask to sign in: the user may be signed in in page ${pageId} only. ${busyTabAdvice(session, caller.id, pageId).text}`
}

/** Model-facing refusal for touching another agent's tab. */
export function otherAgentRefusal(
  session: BrowserSession,
  tool: string,
  pageId: number,
): string {
  const tabId = session.pages.getInfo(pageId)?.tabId
  const claim =
    typeof tabId === 'number' ? tabOwnershipOf(session).get(tabId) : undefined
  return `${tool}: page ${pageId} is in use by another agent${claim ? ` (${claim.label})` : ''}. Agents never touch each other's tabs; work in your own pages (tabs action="new").`
}

/** What the agent can do about a page of its own that asks "Leave site?". */
export const LEAVE_DIALOG_HINT =
  'Answer it with `dialog`: accept closes the tab and loses that work, dismiss keeps the tab open.'

/** What to do about a user tab the user asked to have closed. */
export const CLOSE_APPROVAL_HINT =
  'If the user asked you to close it, ask once with ask_user kind "approval" and close_pages listing every page to close; after they approve, close'

/** What Full access is told instead of CLOSE_APPROVAL_HINT. */
export const FULL_CLOSE_HINT =
  'In Full access close it with tabs action="close" when the task needs it.'

/**
 * Closing a window or a tab group closes every tab in it, so it takes the same
 * right as closing those tabs one by one (tabs close): the user's own tabs
 * need their approval, which this uses up. `tabIds` are the tabs inside that
 * the browser reported; `unlisted` counts those it did not name (tabs list
 * leaves out extension and DevTools pages), which nobody could have approved.
 * Returns a model-facing refusal, or null when the caller may close it.
 */
export function refuseClosingUserTabs(
  session: BrowserSession,
  caller: TabCaller,
  what: string,
  tabIds: readonly number[],
  pages: readonly PageInfo[],
  unlisted = 0,
): string | null {
  claimOwnPopups(session, caller)
  const ownership = tabOwnershipOf(session)
  const pageByTab = new Map(pages.map((page) => [page.tabId, page]))
  const kept = tabIds.filter(
    (tabId) => !ownership.mayClose(tabId, caller, pageByTab.get(tabId)?.url),
  )
  const keptPages = pages.filter((page) => kept.includes(page.tabId))
  const hidden = kept.length - keptPages.length + unlisted
  const own = 'Otherwise close only your own pages with tabs action="close".'
  if (hidden > 0) {
    return `${what} also holds ${hidden} tab(s) that are not in tabs list, such as an extension's page. They may be the user's, so leave it open. ${own}`
  }
  if (keptPages.length > 0) {
    const next = caller.fullAccess
      ? `${FULL_CLOSE_HINT} ${own}`
      : `${CLOSE_APPROVAL_HINT} it again. ${own}`
    return `${what} holds the user's own page(s) ${keptPages.map((page) => page.pageId).join(', ')}. ${next}`
  }
  for (const tabId of tabIds) {
    ownership.takeCloseGrant(tabId, caller, pageByTab.get(tabId)?.url)
  }
  return null
}

/** The tab that opened the popup `targetId`, when it was recorded as one. */
export function openerTabId(
  session: BrowserSession,
  targetId: string,
): number | undefined {
  const popup = pageUiOf(session)
    ?.recentPopups()
    .find((record) => record.targetId === targetId)
  if (popup?.openerPageId === undefined) return undefined
  return session.pages.getInfo(popup.openerPageId)?.tabId
}

/**
 * Tools that act in the page they name, and so can make it open a popup. The
 * server's own ones (server-tools.ts) belong here too.
 */
const PAGE_ACTION_TOOLS = new Set([
  'act',
  'clipboard',
  'computer',
  'consent_dismiss',
  'dialog',
  'download',
  'drop',
  'evaluate',
  'file_chooser',
  'fill_from_document',
  'navigate',
  'playbook_replay',
  'totp_fill',
  'upload',
  'webmcp',
])

/** Their actions that only look at the page or wait. */
const LOOKING_ACTIONS = new Set([
  ...READING_ACTIONS,
  'cursor_position',
  'read',
  'screenshot',
  'wait',
  'zoom',
])

/**
 * Watches one call for popups its own actions open and records them as the
 * caller's (`PopupRecord.openedBy`). Every other popup is the user's: in a tab
 * the user handed over, the user clicks links too, also while a call there is
 * still waiting (a download, a slow script). So there a popup counts only when
 * it opened while the caller acted in that tab or just after: at the start of
 * the call, or at a click or script the server noted during it
 * (browser-tool-dispatch.ts). In a tab the caller opened itself the whole call
 * counts. Returns what to call when the call is over.
 */
export async function watchOwnPopups(
  session: BrowserSession,
  caller: TabCaller,
  tool: string,
  args: Record<string, unknown>,
): Promise<(() => Promise<void>) | undefined> {
  const tracker = pageUiOf(session)
  if (!tracker) return undefined
  claimOwnPopups(session, caller)
  const pageId = typeof args.page === 'number' ? args.page : undefined
  const acts =
    pageId === undefined ? tool === 'run' : PAGE_ACTION_TOOLS.has(tool)
  if (!acts) return undefined
  // Without it a popup is never matched to its tab.
  await tracker.ensureTargetDiscovery?.().catch(() => {})
  const cursor = tracker.popupCursor?.()
  const ownership = tabOwnershipOf(session)
  const tabOf = (id: number) => session.pages.getInfo?.(id)?.tabId
  // Now, as the page may be closed by the end of the call.
  const named = pageId === undefined ? undefined : tabOf(pageId)
  if (named !== undefined && !LOOKING_ACTIONS.has(String(args.action))) {
    ownership.startAction(named, caller.id)()
  }
  return async () => {
    const own =
      cursor === undefined
        ? []
        : tracker.popupsSince(cursor).filter((popup) => {
            const { openerPageId } = popup
            if (openerPageId === undefined) return false
            if (pageId !== undefined && openerPageId !== pageId) return false
            const opener = named ?? tabOf(openerPageId)
            if (opener === undefined) return false
            return (
              ownership.openedBy(opener, caller) ||
              (mayWorkIn(session, caller, opener) &&
                ownership.actedAt(opener, caller.id, popup.at))
            )
          })
    for (const popup of own) popup.openedBy = caller.id
    if (named !== undefined && ownership.openedBy(named, caller)) {
      ownership.startAction(named, caller.id)()
    }
    if (own.length === 0) return
    await session.pages.list().catch(() => {})
    claimOwnPopups(session, caller)
  }
}

/** Whether `tabId` is the caller's or one the user handed to it. */
function mayWorkIn(
  session: BrowserSession,
  caller: TabCaller,
  tabId: number,
): boolean {
  const { kind } = tabOwnershipOf(session).view(tabId, caller)
  if (kind === 'you') return true
  return kind === 'user' && (caller.grantedTabIds?.includes(tabId) ?? false)
}

/**
 * Claims the popups `caller`'s own actions opened, once their tabs are listed.
 * Without this such a popup read as the user's own tab, and the agent could
 * not use or close it any more once the tab that opened it was gone.
 */
export function claimOwnPopups(
  session: BrowserSession,
  caller: TabCaller | undefined,
): void {
  if (!caller) return
  const ownership = tabOwnershipOf(session)
  for (const popup of pageUiOf(session)?.recentPopups?.() ?? []) {
    if (!popup.openedBy && isLatePopup(session, caller, popup)) {
      popup.openedBy = caller.id
    }
    if (popup.openedBy !== caller.id || !popup.targetId) continue
    const tabId = session.pages.getInfoByTarget?.(popup.targetId)?.tabId
    // One that was claimed before may have been given back since.
    if (typeof tabId === 'number' && !ownership.get(tabId)) {
      ownership.claim(tabId, caller)
    }
  }
}

/**
 * A popup that followed the caller's last action in a tab it opened itself.
 * Not in a handed-over tab: there it may just as well be the user's click.
 */
function isLatePopup(
  session: BrowserSession,
  caller: TabCaller,
  popup: PopupRecord,
): boolean {
  if (popup.openerPageId === undefined) return false
  const opener = session.pages.getInfo?.(popup.openerPageId)?.tabId
  if (typeof opener !== 'number') return false
  const ownership = tabOwnershipOf(session)
  return (
    ownership.openedBy(opener, caller) &&
    ownership.actedAt(opener, caller.id, popup.at)
  )
}

/**
 * Wraps the session so pages this call opens are claimed for `caller` the
 * moment Chrome creates them (before load waits), whatever tool opened them.
 */
export function claimingSession(
  session: BrowserSession,
  caller: TabCaller,
): BrowserSession {
  // Lightweight test doubles may have no page registry to wrap.
  if (typeof session.pages !== 'object' || session.pages === null) {
    return session
  }
  const ownership = tabOwnershipOf(session)
  const pages = new Proxy(session.pages, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property !== 'newPage') return value.bind(target)
      return async (...args: unknown[]) => {
        const options = (args[1] ?? {}) as Parameters<
          BrowserSession['pages']['newPage']
        >[1]
        const pageId = (await Reflect.apply(value, target, [
          args[0],
          {
            ...options,
            onCreated: (tabId: number) => {
              ownership.claim(tabId, caller)
              options?.onCreated?.(tabId)
            },
          },
        ])) as number
        await keepTabLive(session, pageId)
        return pageId
      }
    },
  })
  return new Proxy(session, {
    get(target, property) {
      if (property === 'pages') return pages
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const liveSessions = new WeakMap<object, Set<string>>()

/**
 * Keeps a tab the agent works in running like a foreground tab.
 *
 * Chromium hides background tabs: no frames are produced, so
 * IntersectionObserver-driven lazy loading and infinite scroll never fire,
 * requestAnimationFrame stops and the tab may be frozen. Focus emulation makes
 * the renderer treat the page as focused and visible for this debugger
 * session, and the `active` lifecycle state thaws a frozen page. Both are
 * per-session overrides: they vanish when the session detaches, and
 * `releaseTabLive` turns them off when the agent gives the tab back or its run
 * ends (`releaseTabsLive`).
 */
export async function keepTabLive(
  session: BrowserSession,
  pageId: number,
): Promise<boolean> {
  try {
    const { session: page, sessionId } = await session.pages.getSession(pageId)
    const key = (session as { protocol?: object }).protocol ?? session
    let applied = liveSessions.get(key)
    if (!applied) {
      applied = new Set()
      liveSessions.set(key, applied)
    }
    if (applied.has(sessionId)) return true
    // Noted before it is sent, so a release meanwhile is not overwritten.
    applied.add(sessionId)
    try {
      await page.Emulation.setFocusEmulationEnabled({ enabled: true })
    } catch (error) {
      applied.delete(sessionId)
      throw error
    }
    await page.Page.setWebLifecycleState({ state: 'active' }).catch(() => {})
    return true
  } catch {
    // Best effort: a page that cannot take the override still works, only
    // with background throttling.
    return false
  }
}

/**
 * Whether keepTabLive holds focus emulation on this debugger session, so an
 * operation that toggles emulation for itself can leave it on afterwards.
 */
export function isTabKeptLive(
  session: BrowserSession,
  sessionId: string | undefined,
): boolean {
  if (!sessionId) return false
  const key = (session as { protocol?: object }).protocol ?? session
  return liveSessions.get(key)?.has(sessionId) ?? false
}

/**
 * Undoes keepTabLive when a tab goes back to the user. `stillNeeded` is asked
 * at the last moment, for a tab that may be taken again meanwhile.
 */
export async function releaseTabLive(
  session: BrowserSession,
  pageId: number,
  stillNeeded?: () => boolean,
): Promise<void> {
  try {
    // A tab that sleeps has nothing to undo.
    const { session: page, sessionId } = await session.pages.getSession(
      pageId,
      { wake: false },
    )
    if (stillNeeded?.()) return
    const key = (session as { protocol?: object }).protocol ?? session
    liveSessions.get(key)?.delete(sessionId)
    // Input needs it back on in a hidden tab (see core/input/focus).
    forgetInputFocus(page)
    await page.Emulation.setFocusEmulationEnabled({ enabled: false })
  } catch {
    // The tab may already be closed.
  }
}

/**
 * Lets the tabs a run worked in go back to the background once it is over:
 * `tabIds` and every tab `ownerId` has claimed. Otherwise the page went on
 * believing it is in front, and marked messages read or kept animating. The
 * claims stay, so the owner's next turn makes a tab live again when it uses it.
 * A tab a running agent holds is left alone. `endWork` undoes what else the run
 * left on in a page (run-end.ts, which imports this file through its tools).
 */
export async function releaseTabsLive(
  session: BrowserSession,
  ownerId: string,
  tabIds: readonly number[] = [],
  endWork?: (session: BrowserSession, pageId: number) => Promise<void>,
): Promise<void> {
  const ownership = tabOwnershipOf(session)
  const ended = new Set([...tabIds, ...ownership.ownedBy(ownerId)])
  if (ended.size === 0) return
  const pages = await session.pages.list().catch(() => [])
  await Promise.all(
    pages
      .filter((page) => ended.has(page.tabId))
      .map(async (page) => {
        const stillNeeded = () => ownership.heldByOther(page.tabId, undefined)
        if (!stillNeeded()) await endWork?.(session, page.pageId)
        await releaseTabLive(session, page.pageId, stillNeeded)
      }),
  )
}
