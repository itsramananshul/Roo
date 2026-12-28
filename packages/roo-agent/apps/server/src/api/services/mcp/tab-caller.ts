/**
 * Maps the server's notion of "who is calling" onto browser tab ownership
 * (`@roo/browser-core/core/tab-ownership`, enforced in browser-mcp's
 * tab-guard.ts).
 *
 * A leased call belongs to its conversation: every turn of one conversation
 * shares the tabs it opened, and the tabs of the current turn's browser
 * context (the tab the user started the run on and tabs attached to the
 * message) count as handed over by the user. In Full access every tab of the
 * user does.
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'

const CONVERSATION_OWNER_PREFIX = 'conversation:'

export function conversationOwnerId(conversationId: string): string {
  return `${CONVERSATION_OWNER_PREFIX}${conversationId}`
}

/** The conversation id inside an owner id, or undefined for other owners. */
export function conversationIdOfOwner(ownerId: string): string | undefined {
  return ownerId.startsWith(CONVERSATION_OWNER_PREFIX)
    ? ownerId.slice(CONVERSATION_OWNER_PREFIX.length)
    : undefined
}

/**
 * Chrome tab ids the user handed to this turn. A context tab's `id` is a
 * Chrome tab id, except on older scheduled contexts that stored the page id
 * there, so a resolved `pageId` wins.
 */
export function grantedTabIds(
  session: Pick<BrowserSession, 'pages'>,
  browserContext: BrowserContext | undefined,
): number[] {
  const tabs = [
    ...(browserContext?.activeTab ? [browserContext.activeTab] : []),
    ...(browserContext?.selectedTabs ?? []),
  ]
  const ids = new Set<number>()
  for (const tab of tabs) {
    const fromPage =
      tab.pageId !== undefined ? session.pages.getTabId(tab.pageId) : undefined
    ids.add(fromPage ?? tab.id)
  }
  return [...ids]
}

/**
 * The Chrome tab this turn started on (the panel's tab, or the New Tab chat
 * itself): the run's own "current page", whatever tab is in front.
 */
export function contextTabId(
  session: Pick<BrowserSession, 'pages'>,
  browserContext: BrowserContext | undefined,
): number | undefined {
  const tab = browserContext?.activeTab
  if (!tab) return undefined
  const fromPage =
    tab.pageId !== undefined ? session.pages.getTabId(tab.pageId) : undefined
  return fromPage ?? tab.id
}

export function conversationCaller(input: {
  session: Pick<BrowserSession, 'pages'>
  conversationId: string
  label?: string
  browserContext: BrowserContext | undefined
  /** When the user sent `browserContext` along. */
  grantedAt?: number
  fullAccess?: boolean
}): TabCaller {
  const current = contextTabId(input.session, input.browserContext)
  return {
    id: conversationOwnerId(input.conversationId),
    label: input.label ?? 'agent run',
    grantedTabIds: grantedTabIds(input.session, input.browserContext),
    ...(input.grantedAt !== undefined && { grantedAt: input.grantedAt }),
    ...(current !== undefined && { contextTabId: current }),
    ...(input.fullAccess && { fullAccess: true }),
  }
}
