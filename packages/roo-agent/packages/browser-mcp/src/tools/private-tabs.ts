import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import {
  isPrivateWindow,
  type WindowInfo,
} from '@roo/browser-core/core/windows'
import type { ToolContext } from './framework'

/**
 * Private (incognito) tabs belong to the chat started in their window. Every
 * other chat and outside MCP client neither sees nor reaches them, except a
 * tab the user handed over and the caller's own tabs.
 */

type Viewer = Pick<ToolContext, 'session' | 'caller' | 'defaultWindowId'>

export function visibleToCaller(ctx: Viewer, page: PageInfo): boolean {
  if (!page.isPrivate) return true
  if (
    ctx.defaultWindowId !== undefined &&
    page.windowId === ctx.defaultWindowId
  ) {
    return true
  }
  const { caller } = ctx
  if (!caller) return false
  // The chat's tab may have been moved to another window meanwhile, and its
  // own tabs open elsewhere once its window is closed.
  return (
    caller.contextTabId === page.tabId ||
    (caller.grantedTabIds?.includes(page.tabId) ?? false) ||
    tabOwnershipOf(ctx.session).get(page.tabId)?.ownerId === caller.id
  )
}

/** The windows `ctx` may know of: private ones only with a tab it may see. */
export async function visibleWindows(
  ctx: Viewer,
  windows: readonly WindowInfo[],
): Promise<WindowInfo[]> {
  if (!windows.some(isPrivateWindow)) return [...windows]
  const pages = await ctx.session.pages.list().catch(() => [])
  return windows.filter(
    (window) =>
      !isPrivateWindow(window) ||
      window.windowId === ctx.defaultWindowId ||
      pages.some(
        (page) =>
          page.windowId === window.windowId && visibleToCaller(ctx, page),
      ),
  )
}

/**
 * The page in front, for a caller without one of its own. With a private
 * window in front that is hidden from it, the tab in front of its own window
 * or of the window used before.
 */
export async function frontPage(ctx: Viewer): Promise<PageInfo | undefined> {
  const front = await ctx.session.pages.getActive()
  if (!front) return undefined
  if (visibleToCaller(ctx, front)) return front
  const inFront = (await ctx.session.pages.list()).filter(
    (page) => page.isActive && !page.hidden && visibleToCaller(ctx, page),
  )
  // Listed with the window used last first.
  const windows = await ctx.session.windows.list().catch(() => [])
  const order = [
    ctx.defaultWindowId,
    ...windows.map((window) => window.windowId),
  ]
  for (const windowId of order) {
    if (windowId === undefined) continue
    const page = inFront.find((entry) => entry.windowId === windowId)
    if (page) return page
  }
  return inFront[0]
}

/** The first page a call names that its caller must not know of. */
export async function hiddenPageNamed(
  ctx: Viewer,
  args: Record<string, unknown>,
): Promise<number | undefined> {
  const pages = ctx.session?.pages as
    | Partial<BrowserSession['pages']>
    | undefined
  if (!pages?.getInfo) return undefined
  const named = [args.page, ...(Array.isArray(args.pages) ? args.pages : [])]
  const ids = named.filter((id): id is number => typeof id === 'number')
  if (ids.some((id) => !pages.getInfo?.(id))) {
    await pages.list?.().catch(() => [])
  }
  return ids.find((id) => {
    const info = pages.getInfo?.(id)
    return info !== undefined && !visibleToCaller(ctx, info)
  })
}

/** BrowserSession methods whose first argument is the page they work in. */
const PAGE_METHODS: ReadonlySet<PropertyKey> = new Set([
  'observe',
  'input',
  'nav',
  'screenshot',
  'cdpJsonForPage',
])

/** PageManager methods that take a page id and work in that page. */
const PAGE_ID_METHODS: ReadonlySet<PropertyKey> = new Set([
  'activate',
  'close',
  'getAttachedSession',
  'getSession',
])

/** The session as a `run` script gets it: without the pages hidden from it. */
export function withoutHiddenPages(ctx: Viewer): BrowserSession {
  const { session } = ctx
  if (typeof session.pages !== 'object' || session.pages === null) {
    return session
  }
  const shown = <T extends PageInfo | null | undefined>(page: T) =>
    page && !visibleToCaller(ctx, page) ? undefined : page
  const refuseHidden = (pageId: unknown) => {
    if (typeof pageId !== 'number') return
    const info = session.pages.getInfo?.(pageId)
    if (info && !shown(info)) throw new Error(`Unknown page ${pageId}.`)
  }
  const pages = new Proxy(session.pages, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      const call = (args: unknown[]) => Reflect.apply(value, target, args)
      if (property === 'list') {
        return async (...args: unknown[]) =>
          ((await call(args)) as PageInfo[]).filter((page) => shown(page))
      }
      if (property === 'getActive') {
        return async () => shown((await call([])) as PageInfo | null) ?? null
      }
      if (property === 'refresh') {
        return async (...args: unknown[]) =>
          shown((await call(args)) as PageInfo | undefined)
      }
      if (property === 'getInfo') {
        return (...args: unknown[]) => shown(call(args) as PageInfo | undefined)
      }
      if (PAGE_ID_METHODS.has(property)) {
        return (...args: unknown[]) => {
          refuseHidden(args[0])
          return call(args)
        }
      }
      return value.bind(target)
    },
  })
  return new Proxy(session, {
    get(target, property) {
      if (property === 'pages') return pages
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (!PAGE_METHODS.has(property)) return value.bind(target)
      return (...args: unknown[]) => {
        refuseHidden(args[0])
        return Reflect.apply(value, target, args)
      }
    },
  })
}
