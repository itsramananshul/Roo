import type {
  ConversationPanelAssignment,
  ConversationRunning,
  ConversationWorkingTab,
} from '@roo/shared/schemas/conversation-panels'
import { storage } from '@wxt-dev/storage'

export type ConversationPanelViews = Record<
  string,
  ConversationPanelAssignment & { autoOpenAttempted?: string }
>

/**
 * Background-owned tab routing table consumed by thin side-panel views.
 * Session storage survives worker suspension but resets with the browser,
 * matching the lifetime of Chrome tab ids.
 */
export const conversationPanelViewsStorage =
  storage.defineItem<ConversationPanelViews>(
    'session:roo.side_panel.conversation_views',
    { fallback: {} },
  )

/** Tabs currently glowing, keyed by tab id, with the run that lit them. */
export type ConversationGlowTabs = Record<
  string,
  Omit<ConversationWorkingTab, 'tabId'>
>

/**
 * The glow the broker has switched on, kept beside the routing table so a
 * worker that wakes after a run ended can still switch those glows off.
 */
export const conversationGlowTabsStorage =
  storage.defineItem<ConversationGlowTabs>('session:roo.side_panel.glow_tabs', {
    fallback: {},
  })

/**
 * Conversations with a run in flight, as the panel stream last reported
 * them (the list's running badges read it too). A view showing one of them follows its run, whatever tab
 * the run is routed to (or none, for a run started from the phone), with
 * no poll of its own.
 */
export const runningConversationsStorage = storage.defineItem<
  ConversationRunning[]
>('session:roo.side_panel.running_conversations', { fallback: [] })

/** Local side-panel bookkeeping that must survive a background-worker restart. */
export interface ConversationPanelLocalState {
  /** Panels the user closed in a tab, key `<tabId>:<conversationId>`. */
  closed: Record<string, true>
  /** Tabs a chat's run has worked in, so a later front switch still knows them. */
  worked: Record<string, string>
  /** Tabs whose panel is open, with the chat it was asked to show. */
  open: Record<string, { conversationId?: string }>
  /** Home-page chat tabs, which show a chat without a side panel. */
  homeChats: Record<string, string>
  /**
   * Panels that open when their tab is ready: it was replaced while asleep, or
   * its panel was just closing.
   */
  pendingOpen: Record<string, string>
}

export function emptyPanelLocalState(): ConversationPanelLocalState {
  return { closed: {}, worked: {}, open: {}, homeChats: {}, pendingOpen: {} }
}

/**
 * Session storage survives worker suspension but resets with the browser,
 * matching the lifetime of Chrome tab ids.
 */
export const conversationPanelLocalStateStorage =
  storage.defineItem<ConversationPanelLocalState>(
    'session:roo.side_panel.local_state',
    { fallback: emptyPanelLocalState() },
  )

export function panelClosedKey(tabId: number, conversationId: string): string {
  return `${tabId}:${conversationId}`
}

/** The active tab of each window, so closing a tab knows whether it was in front. */
export type ConversationActiveTabs = Record<string, number>

export const conversationActiveTabsStorage =
  storage.defineItem<ConversationActiveTabs>(
    'session:roo.side_panel.active_tabs',
    { fallback: {} },
  )

/** Which conversation each tab's panel last showed, remembered across panel closes. */
export type ConversationPanelSelections = Record<string, string>

export const conversationPanelSelectionsStorage =
  storage.defineItem<ConversationPanelSelections>(
    'session:roo.side_panel.conversation_selections',
    { fallback: {} },
  )

async function updateConversationSelections(
  change: (
    selections: ConversationPanelSelections,
  ) => ConversationPanelSelections | undefined,
): Promise<void> {
  const run = async () => {
    const current = await conversationPanelSelectionsStorage.getValue()
    const next = change(current)
    if (next) await conversationPanelSelectionsStorage.setValue(next)
  }
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks) {
    await (locks.request(
      'roo-panel-conversation-selections',
      run,
    ) as Promise<void>)
    return
  }
  await run()
}

export function rememberConversationForTab(
  tabId: number | undefined,
  conversationId: string,
): Promise<void> {
  if (tabId === undefined) return Promise.resolve()
  return updateConversationSelections((selections) => {
    const key = String(tabId)
    if (selections[key] === conversationId) return undefined
    return { ...selections, [key]: conversationId }
  })
}

export function forgetConversationForTab(
  tabId: number | undefined,
  conversationId?: string,
): Promise<void> {
  if (tabId === undefined) return Promise.resolve()
  return updateConversationSelections((selections) => {
    const key = String(tabId)
    if (!(key in selections)) return undefined
    if (conversationId !== undefined && selections[key] !== conversationId)
      return undefined
    const next = { ...selections }
    delete next[key]
    return next
  })
}

export function moveConversationForTab(
  fromTabId: number,
  toTabId: number,
): Promise<void> {
  if (fromTabId === toTabId) return Promise.resolve()
  return updateConversationSelections((selections) => {
    const fromKey = String(fromTabId)
    const conversationId = selections[fromKey]
    if (conversationId === undefined) return undefined
    const next = { ...selections }
    delete next[fromKey]
    next[String(toTabId)] = conversationId
    return next
  })
}

/** A conversation the user asked to see in a tab's panel. */
export interface RequestedConversation {
  tabId: number
  conversationId: string
  at: number
}

/**
 * Tells a tab's panel which conversation to open, for a click outside it (the
 * notification of a question). Written before the panel opens, so a panel
 * that is only mounting finds it too.
 */
export const requestedConversationStorage =
  storage.defineItem<RequestedConversation | null>(
    'session:roo.side_panel.requested_conversation',
    { fallback: null },
  )

export function conversationForTab(
  views: ConversationPanelViews,
  tabId: number | undefined,
): ConversationPanelAssignment | undefined {
  return tabId === undefined ? undefined : views[String(tabId)]
}
