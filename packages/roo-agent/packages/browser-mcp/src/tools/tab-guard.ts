import { forgetInputFocus } from '@roo/browser-core/core/input/focus'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import type { ToolDefinition } from './framework'
import { pageUiOf } from './page-ui-notes'

/**
 * The browser-tool side of tab ownership (registry: browser-core
 * tab-ownership.ts). executeTool calls in here so every caller with an
 * identity (a conversation run, an ACP CLI, an external MCP session) goes
 * through the same rules:
 *
 *   1. before a page-changing tool runs, the target tab must be the caller's,
 *      handed over by the user, or a popup of one of its tabs;
 *   2. tabs the call opens are claimed for the caller as they are created;
 *   3. a tab the caller drives is kept "live" even in the background.
 */

/** Actions that only read, whatever the tool's annotation says. */
const READING_ACTIONS = new Set(['list', 'status', 'get', 'active', 'audit'])

/** Whether a call with these args changes the page named by `page`. */
export function drivesPage(
  def: Pick<ToolDefinition, 'name' | 'annotations'>,
  args: Record<string, unknown>,
): boolean {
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
 * Checks (and, for handed-over tabs and popups, records) the caller's right
 * to drive `pageId`. Returns a model-facing refusal, or null when allowed.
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
  const ownership = tabOwnershipOf(session)
  const decision = ownership.checkDrive(
    info.tabId,
    caller,
    openerTabId(session, info.targetId),
  )
  if (decision.ok) {
    // Cached per CDP session, so this is free after the first call; a
    // re-attached session gets the override again.
    await keepTabLive(session, pageId)
    return null
  }
  if (decision.reason === 'other-agent') {
    return `Page ${pageId} is in use by another agent (${decision.claim.label}). Agents never take each other's tabs: open your own with tabs action="new" (copy the URL from tabs list), or wait until that agent releases it.`
  }
  const handedOff =
    decision.claim?.mark === 'handoff' && decision.claim.ownerId === caller.id
  return handedOff
    ? `Page ${pageId} was handed off to the user and is theirs now. To keep working, open a new tab with tabs action="new", or ask the user (ask_user) to hand it back by attaching it to their message.`
    : `Page ${pageId} is the user's own tab, which agents do not drive unless the user hands it over (starts the task on it or attaches it to the message). Open your own copy with tabs action="new" and its URL from tabs list, or ask the user (ask_user kind "takeover") to do this step.`
}

/** Keeps the caller's claim on the page a call names from going idle. */
export function noteTabUse(
  session: BrowserSession,
  caller: TabCaller,
  pageId: unknown,
): void {
  if (typeof pageId !== 'number') return
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const tabId = pages?.getInfo?.(pageId)?.tabId
  if (typeof tabId === 'number') tabOwnershipOf(session).touch(tabId, caller.id)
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
 * `releaseTabLive` turns them off when the agent gives the tab back.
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
    await page.Emulation.setFocusEmulationEnabled({ enabled: true })
    await page.Page.setWebLifecycleState({ state: 'active' }).catch(() => {})
    applied.add(sessionId)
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

/** Undoes keepTabLive when a tab goes back to the user. */
export async function releaseTabLive(
  session: BrowserSession,
  pageId: number,
): Promise<void> {
  try {
    const { session: page, sessionId } = await session.pages.getSession(pageId)
    const key = (session as { protocol?: object }).protocol ?? session
    liveSessions.get(key)?.delete(sessionId)
    await page.Emulation.setFocusEmulationEnabled({ enabled: false })
    // Input needs it back on in a hidden tab (see core/input/focus).
    forgetInputFocus(page)
  } catch {
    // The tab may already be closed.
  }
}
