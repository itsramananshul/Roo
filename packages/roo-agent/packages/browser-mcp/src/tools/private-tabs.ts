import { types } from 'node:util'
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

/** Whether a private window is open that `ctx` must not know of. */
export async function hasHiddenWindow(ctx: Viewer): Promise<boolean> {
  try {
    const windows = await ctx.session.windows.list()
    return (await visibleWindows(ctx, windows)).length < windows.length
  } catch {
    return true
  }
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
  const named = [args.page, args.pages, args.close_pages].flat()
  const ids = named.filter((id): id is number => typeof id === 'number')
  if (ids.some((id) => !pages.getInfo?.(id))) {
    await pages.list?.().catch(() => [])
  }
  return ids.find((id) => {
    const info = pages.getInfo?.(id)
    return info !== undefined && !visibleToCaller(ctx, info)
  })
}

/** BrowserSession methods that hand out an object working in one page. */
const PAGE_OBJECT_METHODS: ReadonlySet<PropertyKey> = new Set([
  'observe',
  'input',
  'nav',
])

/** BrowserSession methods whose first argument is the page they work in. */
const PAGE_METHODS: ReadonlySet<PropertyKey> = new Set([
  ...PAGE_OBJECT_METHODS,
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

/** Raw commands that name or reach tabs and windows of the whole browser. */
const BROWSER_WIDE = /^(?:Target\.|Browser\.(?!createTab$|getVersion$))/

/** The domains of BROWSER_WIDE, which a page's own session has as well. */
const BROWSER_WIDE_DOMAINS: ReadonlySet<PropertyKey> = new Set([
  'Browser',
  'Target',
])

type Method = (...args: unknown[]) => unknown

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null

/** Whether `value` is a connection to a page, with the protocol's domains. */
function isPageApi(value: unknown): value is object {
  return (
    isObject(value) &&
    [...BROWSER_WIDE_DOMAINS].some((domain) =>
      isObject(Reflect.get(value, domain)),
    )
  )
}

/** What a script may still use while a private tab is hidden from it. */
const SCRIPT_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  ...PAGE_METHODS,
  'pages',
  'cdp',
  'cdpJson',
  'isConnected',
  'connectionEpoch',
])
const SCRIPT_PAGE_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  ...PAGE_ID_METHODS,
  'list',
  'newPage',
  'getActive',
  'getInfo',
  'getInfoByTarget',
  'getInfoBySession',
  'getTabId',
  'refresh',
  'resolveTabIds',
])

/** `target` without the members a script could find hidden tabs through. */
function limited<T extends object>(
  target: T,
  allowed: ReadonlySet<PropertyKey>,
  isLimited: () => boolean,
  get: (property: PropertyKey, value: unknown) => unknown,
): T {
  const isWithheld = (property: PropertyKey) =>
    typeof property === 'string' &&
    !allowed.has(property) &&
    property in target &&
    // toString and the like, which logging an object reads.
    !(property in Object.prototype) &&
    isLimited()
  return new Proxy(target, {
    get(_, property) {
      if (isWithheld(property)) {
        throw new Error(
          `browser.${String(property)} is not available while a private window of the user is open. Use browser.pages.list() and the methods that take a page id.`,
        )
      }
      return get(property, Reflect.get(target, property, target))
    },
    getOwnPropertyDescriptor(_, property) {
      return isWithheld(property)
        ? undefined
        : Reflect.getOwnPropertyDescriptor(target, property)
    },
  })
}

/** The session as a `run` script gets it: without the pages hidden from it. */
export async function withoutHiddenPages(ctx: Viewer): Promise<BrowserSession> {
  const { session } = ctx
  if (typeof session.pages !== 'object' || session.pages === null) {
    return session
  }
  let hasHidden = false
  const look = async () => {
    if (!session.pages.list) return
    const all = await session.pages
      .list({ includeHidden: true })
      .catch(() => undefined)
    // Unknown counts as hidden, until a listing says otherwise.
    hasHidden = all?.some((page) => !visibleToCaller(ctx, page)) ?? true
  }
  await look()

  const shown = <T extends PageInfo | null | undefined>(page: T) =>
    page && !visibleToCaller(ctx, page) ? undefined : page
  const refuseHidden = (pageId: unknown) => {
    if (typeof pageId !== 'number' || !session.pages.getInfo) return
    // An unlisted id may be a private tab opened just now.
    if (!shown(session.pages.getInfo(pageId))) {
      throw new Error(`Unknown page ${pageId}. List pages to see what is open.`)
    }
  }
  const refuseRaw = async (method: unknown, sessionId: unknown) => {
    const page =
      typeof sessionId === 'string'
        ? session.pages.getInfoBySession?.(sessionId)
        : undefined
    if (page && !shown(page)) throw new Error(`Unknown session ${sessionId}.`)
    if (!BROWSER_WIDE.test(String(method))) return
    await look()
    if (hasHidden) {
      throw new Error(
        `${method} is not available while a private window of the user is open. Use browser.pages.list() and the methods that take a page id.`,
      )
    }
  }

  /**
   * Event listeners of a page's session hear every page of the browser. While
   * a private tab is hidden, they hear page `pageId` and its frames only.
   */
  const isHeard = (pageId: number, sessionId: string) => {
    const page = session.pages.getInfoBySession?.(sessionId)
    if (page && !shown(page)) return false
    return (
      !hasHidden ||
      page?.pageId === pageId ||
      session
        .pageSessions(pageId)
        .some((attached) => attached.sessionId === sessionId)
    )
  }

  /** One domain of a page's session: no browser-wide command, no other page. */
  const pageDomain = (domain: string, commands: object, pageId: number) =>
    new Proxy(commands, {
      get(_, method) {
        const value = Reflect.get(commands, method, commands)
        if (typeof value !== 'function') return value
        if (method === 'on') {
          return (event: string, handler: (params: unknown) => void) => {
            const { protocol } = session
            if (BROWSER_WIDE_DOMAINS.has(domain) || !protocol?.onSessionEvent) {
              // Such an event does not say which page it is about.
              // Looked at each time: a private window may have opened since.
              const unlessHidden = (params: unknown) => {
                if (hasHidden) return
                look()
                  .then(() => hasHidden || handler(params))
                  // The script's own mistake must not reach the server.
                  .catch(() => undefined)
              }
              return Reflect.apply(value, commands, [event, unlessHidden])
            }
            return protocol.onSessionEvent(
              `${domain}.${event}`,
              (params, sessionId) => {
                if (isHeard(pageId, sessionId)) handler(params)
              },
            )
          }
        }
        if (!BROWSER_WIDE_DOMAINS.has(domain)) return value.bind(commands)
        return async (...args: unknown[]) => {
          await refuseRaw(`${domain}.${String(method)}`, undefined)
          return Reflect.apply(value, commands, args)
        }
      },
    })

  /** What a page's objects hand out, with any connection to the page limited. */
  const handedOut = (value: unknown, pageId: number): unknown => {
    if (value instanceof Promise) {
      return value.then((settled) => handedOut(settled, pageId))
    }
    if (isPageApi(value)) {
      return new Proxy(value, {
        get(_, domain) {
          const commands = Reflect.get(value, domain, value)
          return typeof domain === 'string' && isObject(commands)
            ? pageDomain(domain, commands, pageId)
            : commands
        },
      })
    }
    if (isObject(value) && !types.isProxy(value) && 'session' in value) {
      const page = value.session
      if (isPageApi(page)) return { ...value, session: handedOut(page, pageId) }
    }
    return value
  }

  /** The observer, input or navigation of a page, without its own insides. */
  const pageObject = (target: unknown, pageId: number): unknown => {
    if (!isObject(target)) return target
    return new Proxy(target, {
      get(_, property) {
        const value = Reflect.get(target, property, target)
        if (typeof value === 'function') {
          return (...args: unknown[]) =>
            handedOut(
              Reflect.apply(
                value,
                target,
                args.map((arg) =>
                  typeof arg === 'function'
                    ? (...given: unknown[]) =>
                        (arg as Method)(
                          ...given.map((item) => handedOut(item, pageId)),
                        )
                    : arg,
                ),
              ),
              pageId,
            )
        }
        if (property === 'pages' && isObject(value)) return pages
        if (isObject(value) && Object.hasOwn(target, property) && hasHidden) {
          throw new Error(
            `${String(property)} is not available while a private window of the user is open. Use the methods of browser.observe, browser.input and browser.nav.`,
          )
        }
        return value
      },
    })
  }

  const pages = limited(
    session.pages,
    SCRIPT_PAGE_MEMBERS,
    () => hasHidden,
    (property, value) => {
      if (typeof value !== 'function') return value
      const call = (args: unknown[]) =>
        Reflect.apply(value, session.pages, args)
      if (property === 'list') {
        return async (...args: unknown[]) => {
          const listed = (await call(args)) as PageInfo[]
          const visible = listed.filter((page) => shown(page))
          if (visible.length < listed.length) hasHidden = true
          return visible
        }
      }
      if (property === 'getActive') {
        return async () => shown((await call([])) as PageInfo | null) ?? null
      }
      if (property === 'refresh') {
        return async (...args: unknown[]) =>
          shown((await call(args)) as PageInfo | undefined)
      }
      if (
        property === 'getInfo' ||
        property === 'getInfoByTarget' ||
        property === 'getInfoBySession'
      ) {
        return (...args: unknown[]) => shown(call(args) as PageInfo | undefined)
      }
      if (PAGE_ID_METHODS.has(property)) {
        return (...args: unknown[]) => {
          refuseHidden(args[0])
          return handedOut(call(args), args[0] as number)
        }
      }
      return value.bind(session.pages)
    },
  )
  return limited(
    session,
    SCRIPT_MEMBERS,
    () => hasHidden,
    (property, value) => {
      if (property === 'pages') return pages
      if (typeof value !== 'function') return value
      if (property === 'cdp' || property === 'cdpJson') {
        return async (...args: unknown[]) => {
          await refuseRaw(args[0], args[2])
          return Reflect.apply(value, session, args)
        }
      }
      if (!PAGE_METHODS.has(property)) return value.bind(session)
      if (property === 'cdpJsonForPage') {
        return async (...args: unknown[]) => {
          refuseHidden(args[0])
          await refuseRaw(args[1], undefined)
          return Reflect.apply(value, session, args)
        }
      }
      return (...args: unknown[]) => {
        refuseHidden(args[0])
        const result = Reflect.apply(value, session, args)
        return PAGE_OBJECT_METHODS.has(property)
          ? pageObject(result, args[0] as number)
          : result
      }
    },
  )
}
