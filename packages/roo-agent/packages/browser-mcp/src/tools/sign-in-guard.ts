import { types } from 'node:util'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { pageHandoffRefusal, solvingPageIds } from './challenge-handoff'
import type { ToolContext } from './framework'
import { isData, isPlainObject } from './run-worker'

/**
 * A `run` script may work while the user is signing in on a page, but must not
 * act on that page or read it. The sign-in may begin at any moment, also while
 * the script runs or a call of it waits, so this is checked at every call, on
 * everything live the script got from `browser` and with the result again.
 *
 * What a call can reach is known from the object it is made on (`Reach`). Of
 * the parts of the SDK that `run` does not describe it is not, so they rest
 * while the user signs in somewhere.
 */

type Reach =
  | { of: 'browser' | 'pages' | 'windows' | 'unknown' }
  /** An observer, input or navigation of the page. */
  | { of: 'page'; pageId: number }
  /** Raw commands to the page, or one domain of them. */
  | { of: 'commands'; pageId: number; domain?: string }

type Method = (...args: unknown[]) => unknown

const UNKNOWN: Reach = { of: 'unknown' }

/** Methods whose first argument is the page they work in, by what they give. */
const PAGE_METHODS = new Map<PropertyKey, 'page' | 'commands'>([
  ['observe', 'page'],
  ['input', 'page'],
  ['nav', 'page'],
  ['screenshot', 'page'],
  ['screenshotForTarget', 'page'],
  ['cdpJsonForPage', 'page'],
  ['runFirstInCrossOriginFrames', 'page'],
  ['onPageSessionEvent', 'page'],
  ['pageSessions', 'commands'],
])
const PAGE_ID_METHODS = new Map<PropertyKey, 'page' | 'commands'>([
  ['getSession', 'commands'],
  ['getAttachedSession', 'commands'],
  ['activate', 'page'],
  ['close', 'page'],
  ['move', 'page'],
])

/** Methods that reach no page: they list tabs or open a new one. */
const HARMLESS_METHODS: Partial<Record<Reach['of'], ReadonlySet<PropertyKey>>> =
  {
    browser: new Set(['isConnected', 'connectionEpoch']),
    pages: new Set([
      'list',
      'newPage',
      'getActive',
      'getInfo',
      'getInfoByTarget',
      'getInfoBySession',
      'getTabId',
      'refresh',
      'resolveTabIds',
    ]),
    windows: new Set(['list', 'create']),
  }

/** Raw commands about tabs and windows, and those of them that change none. */
const BROWSER_WIDE = /^(?:Target|Browser)\./
const HARMLESS_COMMANDS =
  /^(?:Target\.(?:getTargets|getTargetInfo|createTarget)|Browser\.(?:get\w+|createTab|createWindow))$/
/** Commands without a page that take in every page. */
const EVERY_PAGE = /^(?:Tracing\.start|Storage\.clear)/

function parsed(params: unknown): Record<string, unknown> {
  try {
    const value = typeof params === 'string' ? JSON.parse(params) : params
    return typeof value === 'object' && value !== null ? value : {}
  } catch {
    return {}
  }
}

/** `browser` as a `run` script gets it: without pages the user signs in on. */
export function withoutSignInPages(
  ctx: Pick<ToolContext, 'session' | 'innerSession' | 'caller'>,
  browser: BrowserSession,
): BrowserSession {
  const { caller, innerSession: session = ctx.session } = ctx
  /** The objects behind the stand-ins, for one that is passed back in. */
  const behind = new WeakMap<object, object>()
  /** One stand-in for each object, so that a script can compare them. */
  const stands = new WeakMap<object, Map<string, object>>()
  /** Targets the script attached to itself, by the session it got. */
  const attached = new Map<string, string>()

  const refusePage = (pageId: unknown) => {
    const refusal =
      typeof pageId === 'number'
        ? pageHandoffRefusal(session, pageId, caller?.id)
        : null
    if (refusal) throw new Error(refusal)
  }
  const refuseWhileSigningIn = (what: string) => {
    const [pageId] = solvingPageIds(session)
    if (pageId === undefined) return
    throw new Error(
      `${what} could reach page ${pageId}, and ${pageHandoffRefusal(session, pageId, caller?.id)} In a script use browser.pages.list() and the methods that take a page id.`,
    )
  }

  const pageOfTarget = async (
    targetId: unknown,
    pages: readonly PageInfo[],
  ): Promise<PageInfo | undefined> => {
    if (typeof targetId !== 'string') return undefined
    const page = pages.find((entry) => entry.targetId === targetId)
    if (page) return page
    const outer = await session.pageOfFrame?.(targetId)
    return pages.find((entry) => entry.targetId === outer?.targetId)
  }
  const isSessionOf = (pageId: number, sessionId: string) =>
    session.pages.getInfoBySession?.(sessionId)?.pageId === pageId ||
    (session.pageSessions?.(pageId) ?? []).some(
      (entry) => entry.sessionId === sessionId,
    )
  const refuseSession = async (
    sessionId: string,
    method: string,
    pages: readonly PageInfo[],
  ) => {
    const page = attached.has(sessionId)
      ? await pageOfTarget(attached.get(sessionId), pages)
      : pages.find((entry) => isSessionOf(entry.pageId, sessionId))
    if (page) refusePage(page.pageId)
    else refuseWhileSigningIn(`${method} in session ${sessionId}`)
  }
  const refuseNamed = async (
    method: string,
    params: Record<string, unknown>,
    pages: readonly PageInfo[],
  ) => {
    const { targetId, tabId, tabIds, sessionId, windowId, groupId } = params
    const tabs = [tabId, tabIds].flat().filter((id) => id !== undefined)
    if (targetId === undefined && sessionId === undefined && !tabs.length) {
      // Only then is it about the whole window or group.
      if (windowId === undefined && groupId === undefined) {
        refuseWhileSigningIn(method)
      }
      for (const page of pages) {
        if (windowId !== undefined && page.windowId !== windowId) continue
        if (groupId !== undefined && page.groupId !== groupId) continue
        refusePage(page.pageId)
      }
      return
    }
    if (typeof sessionId === 'string') {
      await refuseSession(sessionId, method, pages)
    }
    const named = tabs.map((id) => pages.find((page) => page.tabId === id))
    if (targetId !== undefined) named.push(await pageOfTarget(targetId, pages))
    for (const page of named) {
      if (page) refusePage(page.pageId)
      else refuseWhileSigningIn(method)
    }
  }
  const refuseCommand = async (
    method: string,
    params: unknown,
    sessionId: unknown,
  ) => {
    if (solvingPageIds(session).length === 0) return
    const pages = await session.pages.list({ includeHidden: true })
    if (typeof sessionId === 'string') {
      await refuseSession(sessionId, method, pages)
    } else if (EVERY_PAGE.test(method)) refuseWhileSigningIn(method)
    if (!BROWSER_WIDE.test(method) || HARMLESS_COMMANDS.test(method)) return
    await refuseNamed(method, parsed(params), pages)
  }
  const command = async (
    method: string,
    params: unknown,
    sessionId: unknown,
    send: () => unknown,
  ) => {
    await refuseCommand(method, params, sessionId)
    const result = await send()
    const { targetId } = parsed(params)
    const opened = parsed(result).sessionId
    if (
      method === 'Target.attachToTarget' &&
      typeof targetId === 'string' &&
      typeof opened === 'string'
    ) {
      attached.set(opened, targetId)
    }
    if (sessionId !== undefined) {
      await refuseCommand(method, params, sessionId)
    }
    return result
  }

  /**
   * Listens in a page's domain. The connection tells such a listener of every
   * page's events, so while the user signs in it asks whose each one is.
   */
  const listen = (
    method: string,
    subscribe: (handler: Method) => unknown,
    handler: Method,
  ) => {
    const stops = [
      subscribe((...args) => {
        if (solvingPageIds(session).length === 0) handler(...args)
      }),
      session.protocol?.onSessionEvent?.(method, (params, sessionId) => {
        const solving = solvingPageIds(session)
        if (solving.length === 0) return
        if (!solving.some((id) => isSessionOf(id, sessionId))) handler(params)
      }),
    ]
    return () => {
      for (const stop of stops) if (typeof stop === 'function') stop()
    }
  }

  /** What a value found in, or returned from, something of `reach` leads to. */
  const follow = (value: unknown, reach: Reach): unknown => {
    if (value instanceof Promise) {
      return value.then((settled) => {
        // The sign-in may have begun while the call was waiting.
        if ('pageId' in reach) refusePage(reach.pageId)
        return follow(settled, reach)
      })
    }
    const isPlain =
      value instanceof Error || Buffer.isBuffer(value) || isData(value)
    if (isPlain) return value
    if (Array.isArray(value)) return value.map((item) => follow(item, reach))
    const entries =
      !types.isProxy(value) && isPlainObject(value as object)
        ? Object.entries(value as object)
        : undefined
    if (entries && !entries.some(([, item]) => typeof item === 'function')) {
      return Object.fromEntries(
        entries.map(([key, item]) => [
          key,
          follow(
            item,
            key === 'session' && 'pageId' in reach
              ? { of: 'commands', pageId: reach.pageId }
              : reach.of === 'commands'
                ? partOf(reach, key)
                : reach,
          ),
        ]),
      )
    }
    return standIn(value as object, reach)
  }

  const partOf = (reach: Reach, property: PropertyKey): Reach => {
    if (reach.of === 'browser') {
      return property === 'pages' || property === 'windows'
        ? { of: property }
        : UNKNOWN
    }
    return reach.of === 'commands' && !reach.domain
      ? { ...reach, domain: String(property) }
      : UNKNOWN
  }

  /** Passes events on to the script only while it may have them. */
  const heard = (args: unknown[], isMuted: () => boolean) =>
    args.map((arg) =>
      typeof arg === 'function'
        ? (...said: unknown[]) => {
            if (!isMuted()) arg(...said)
          }
        : arg,
    )
  const isSigningInOn = (pageId: number) => () =>
    solvingPageIds(session).includes(pageId)

  /** A call on something that belongs to one page. */
  const callInPage = (
    reach: Extract<Reach, { pageId: number }>,
    name: PropertyKey,
    args: unknown[],
    apply: (args: unknown[]) => unknown,
  ): unknown => {
    refusePage(reach.pageId)
    if (reach.of === 'page' || !reach.domain) {
      return follow(apply(heard(args, isSigningInOn(reach.pageId))), reach)
    }
    const [first, second] = args
    if (name === 'on' && typeof second === 'function') {
      return listen(
        `${reach.domain}.${String(first)}`,
        (handler) => apply([first, handler]),
        second as Method,
      )
    }
    const method = `${reach.domain}.${String(name)}`
    const send = () => apply(args)
    return follow(
      BROWSER_WIDE.test(method)
        ? command(method, first, undefined, send)
        : send(),
      reach,
    )
  }

  /** A call that names the page it works in, or undefined if it is none. */
  const callOnPage = (
    reach: Reach,
    name: PropertyKey,
    args: unknown[],
    apply: (args: unknown[]) => unknown,
  ): { result: unknown } | undefined => {
    const methods =
      reach.of === 'browser'
        ? PAGE_METHODS
        : reach.of === 'pages'
          ? PAGE_ID_METHODS
          : undefined
    const gives = methods?.get(name)
    const [pageId, method, params] = args
    if (!gives || typeof pageId !== 'number') return undefined
    refusePage(pageId)
    const send = () => apply(heard(args, isSigningInOn(pageId)))
    const sent =
      name === 'cdpJsonForPage'
        ? command(String(method), params, undefined, send)
        : send()
    return { result: follow(sent, { of: gives, pageId }) }
  }

  const call = (
    reach: Reach,
    name: PropertyKey,
    given: unknown[],
    apply: (args: unknown[]) => unknown,
  ): unknown => {
    const args = given.map((arg) =>
      typeof arg === 'object' && arg !== null ? (behind.get(arg) ?? arg) : arg,
    )
    // toString and the like, which logging an object reads.
    if (name in Object.prototype) return follow(apply(args), reach)
    if (HARMLESS_METHODS[reach.of]?.has(name)) {
      return follow(apply(args), UNKNOWN)
    }
    if ('pageId' in reach) return callInPage(reach, name, args, apply)
    const onPage = callOnPage(reach, name, args, apply)
    if (onPage) return onPage.result
    const [first, second, third] = args
    if (reach.of === 'browser' && (name === 'cdp' || name === 'cdpJson')) {
      return command(String(first), second, third, () => apply(args))
    }
    if (reach.of === 'windows' && name === 'close') {
      return command(
        'Browser.closeWindow',
        { windowId: first },
        undefined,
        () => apply(args),
      )
    }
    refuseWhileSigningIn(String(name))
    const isAnyoneSigningIn = () => solvingPageIds(session).length > 0
    return follow(apply(heard(args, isAnyoneSigningIn)), UNKNOWN)
  }

  const standIn = (target: object, reach: Reach): object => {
    const known = stands.get(target) ?? new Map<string, object>()
    stands.set(target, known)
    const same = known.get(JSON.stringify(reach))
    if (same) return same
    const stand: object = new Proxy(target, {
      get(_, property) {
        const value = Reflect.get(target, property, target)
        if (typeof value !== 'function') {
          return follow(value, partOf(reach, property))
        }
        return (...args: unknown[]) =>
          call(reach, property, args, (real) =>
            Reflect.apply(value, target, real),
          )
      },
      set(_, property, value) {
        refuseWhileSigningIn(`Changing ${String(property)}`)
        return Reflect.set(target, property, value, target)
      },
      // A function got from elsewhere, such as one that ends a subscription.
      apply: (_, self, args) =>
        call(reach, 'This function', args, (real) =>
          Reflect.apply(target as Method, behind.get(self) ?? self, real),
        ),
    })
    behind.set(stand, target)
    known.set(JSON.stringify(reach), stand)
    return stand
  }

  return standIn(browser, { of: 'browser' }) as BrowserSession
}
