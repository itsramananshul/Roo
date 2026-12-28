/**
 * Another open tab of the site a Full access agent wants the user to sign in
 * to. Some sites keep the sign-in per tab, so a copy of a tab the user is
 * signed in to starts with the sign-in form again: the agent should go on in
 * the user's tab, not ask them to sign in once more.
 */

import type { PageInfo } from '@roo/browser-core/core/pages'
import { isCrashed } from '@roo/browser-core/core/sleeping-tabs'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { isUsersTab } from './busy-tab'
import { probeChallenge, showsSignInForm } from './challenge'
import type { ToolContext } from './framework'
import { pageUiOf } from './page-ui-notes'
import { visibleToCaller } from './private-tabs'
import { pageHeldByOther } from './tab-guard'

export interface OpenSiteTab {
  pageId: number
  title?: string
  url: string
  /** Another agent works in it right now. */
  isBusy?: boolean
}

/** Tabs looked into, so that a window full of them does not hold the agent. */
const MAX_LOOKS = 6

/** Tabs the browser put to sleep that are loaded again for a look. */
const MAX_WAKES = 3

/** By browser and agent, the tabs it was already told to try. */
const toldTabs = new WeakMap<object, Map<string, Set<number>>>()

function toldTo(session: object, callerId: string): Set<number> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  const callers = toldTabs.get(key) ?? new Map<string, Set<number>>()
  toldTabs.set(key, callers)
  const told = callers.get(callerId) ?? new Set<number>()
  callers.set(callerId, told)
  return told
}

/** The run is over: the next one looks at the tabs anew. */
export function forgetSignedInTabs(session: object, callerId: string): void {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  toldTabs.get(key)?.delete(callerId)
}

/** Second-level names under which countries hand out domains (co.uk). */
const SHARED_SECOND_LEVEL = /^(ac|co|com|edu|gov|net|org)$/

/**
 * What two tabs of one site have in common: the domain without its
 * subdomains, as a sign-in often has its own. An address without a domain
 * (localhost, an IP) counts with its port. A wrong guess costs one look.
 */
function siteOf(url: string | undefined): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url ?? '')
  } catch {
    return undefined
  }
  if (!/^https?:$/.test(parsed.protocol)) return undefined
  const labels = parsed.hostname.split('.')
  if (labels.length < 2 || /^[\d.]+$|:/.test(parsed.hostname))
    return parsed.host
  const short =
    labels.length > 2 && SHARED_SECOND_LEVEL.test(labels.at(-2) ?? '')
  return labels.slice(short ? -3 : -2).join('.')
}

/** A sign-in page by its name, for forms whose fields do not say so. */
const SIGN_IN_PAGE = /\b(sign|log)[\s_-]?(in|on)\b|\banmelde/i

export function isNamedSignIn({ title, url }: { title?: string; url: string }) {
  return SIGN_IN_PAGE.test(title ?? '') || SIGN_IN_PAGE.test(pathOf(url))
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

/** Hosts that only sign people in, for some other site. */
const SIGN_IN_HOST = /^(accounts?|auth|idp?|log-?[io]n|sign-?[io]n|sso)\d*\./i

function isSignInAddress(url: string): boolean {
  if (SIGN_IN_PAGE.test(pathOf(url))) return true
  try {
    return SIGN_IN_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

const withoutQuery = (url: string) => url.split(/[?#]/, 1)[0]

/**
 * The site a sign-in page on another domain is for: where the tab was sent
 * before it, or the page that opened it as a popup.
 */
function siteBefore(
  ctx: ToolContext,
  asked: { pageId: number; targetId?: string; url: string },
): string | undefined {
  const tracker = pageUiOf(ctx.session)
  const site = siteOf(asked.url)
  const headings = tracker?.headingsOf?.(asked.pageId) ?? []
  const opener = tracker
    ?.recentPopups?.()
    .findLast(
      (popup) => popup.targetId && popup.targetId === asked.targetId,
    )?.openerPageId
  const urls = [
    opener === undefined ? undefined : ctx.session.pages.getInfo(opener)?.url,
    ...headings,
  ].filter((url) => url !== undefined && siteOf(url) !== undefined) as string[]
  const last = urls.findLast(
    (url) =>
      !isSignInAddress(url) && withoutQuery(url) !== withoutQuery(asked.url),
  )
  // Only sign-in addresses: the first may still be the site's own.
  const before = siteOf(last ?? urls[0])
  return before === site ? undefined : before
}

type Look = 'asks to sign in' | 'no sign-in form' | 'asleep'

async function lookAt(
  ctx: ToolContext,
  page: { pageId: number; url: string },
  wake: boolean,
): Promise<Look> {
  try {
    const { session } = await ctx.session.pages.getSession(page.pageId, {
      wake,
    })
    const asks =
      (await showsSignInForm(session)) ||
      (await probeChallenge(session, page.url)) !== null
    return asks ? 'asks to sign in' : 'no sign-in form'
  } catch (error) {
    return isCrashed(error) ? 'asleep' : 'no sign-in form'
  }
}

/** Whether the page is a sign-in page, by its name or by its fields. */
export async function isSignInPage(
  ctx: ToolContext,
  page: PageInfo,
): Promise<boolean> {
  if (isNamedSignIn(page)) return true
  const { session } = await ctx.session.pages.getSession(page.pageId)
  return await showsSignInForm(session)
}

/**
 * An open tab of the same site as `pageId`, or of the site it signs in to,
 * that shows no sign-in form and that this agent was not told about yet;
 * undefined when `pageId` itself does not ask to sign in. Each tab is named
 * once, so that a tab that does not help cannot keep the agent from asking.
 * One another agent works in is named each time, until it is free.
 */
export async function otherSignedInTab(
  ctx: ToolContext,
  pageId: number,
): Promise<OpenSiteTab | undefined> {
  if (!ctx.caller) return undefined
  const pages = await ctx.session.pages.list()
  const asked = pages.find((page) => page.pageId === pageId)
  const site = siteOf(asked?.url)
  if (!asked || !site) return undefined
  if (!(await isSignInPage(ctx, asked))) return undefined
  const told = toldTo(ctx.session, ctx.caller.id)
  const sites = [siteBefore(ctx, asked), site]
  const rank = (page: { url: string }) => sites.indexOf(siteOf(page.url))
  const candidates = pages
    .filter(
      (page) =>
        page.pageId !== pageId &&
        !told.has(page.pageId) &&
        siteOf(page.url) !== undefined &&
        rank(page) >= 0 &&
        visibleToCaller(ctx, page),
    )
    // A name is only a hint: some sites keep "login" in it once signed in.
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        Number(isNamedSignIn(a)) - Number(isNamedSignIn(b)),
    )
  const isHeld = (page: PageInfo) =>
    pageHeldByOther(ctx.session, ctx.caller, page.pageId)
  const found = await firstSignedIn(
    ctx,
    candidates.filter((page) => !isHeld(page)),
  )
  if (!found) {
    // Only the user's own tabs: one another agent opened for itself says
    // nothing about a sign-in of the user.
    const ownership = tabOwnershipOf(ctx.session)
    const busy = await firstSignedIn(
      ctx,
      candidates.filter((page) => {
        const claim = ownership.get(page.tabId)
        return claim && isUsersTab(claim) && isHeld(page)
      }),
    )
    return (
      busy && {
        pageId: busy.pageId,
        title: busy.title,
        url: busy.url,
        isBusy: true,
      }
    )
  }
  told.add(found.pageId)
  return { pageId: found.pageId, title: found.title, url: found.url }
}

/** The first page without a sign-in form; sleeping tabs only as a last resort. */
async function firstSignedIn(
  ctx: ToolContext,
  pages: readonly PageInfo[],
): Promise<PageInfo | undefined> {
  const asleep: PageInfo[] = []
  let looks = 0
  for (const page of pages) {
    if (looks === MAX_LOOKS) break
    const look = await lookAt(ctx, page, false)
    if (look === 'no sign-in form') return page
    if (look === 'asleep') asleep.push(page)
    else looks++
  }
  for (const page of asleep.slice(0, MAX_WAKES)) {
    if ((await lookAt(ctx, page, true)) === 'no sign-in form') return page
  }
  return undefined
}
