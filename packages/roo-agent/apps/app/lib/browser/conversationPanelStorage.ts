import type {
  ConversationPanelAssignment,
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

export function conversationForTab(
  views: ConversationPanelViews,
  tabId: number | undefined,
): ConversationPanelAssignment | undefined {
  return tabId === undefined ? undefined : views[String(tabId)]
}
