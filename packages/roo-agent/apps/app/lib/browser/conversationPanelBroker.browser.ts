import { firstRunConfettiShownStorage } from '@/lib/onboarding/onboardingStorage'
import { thisWorker } from '@/lib/schedules/thisWorker'
import { bumpScheduleRevision } from '@/modules/schedules/schedules.revision'
import { ConversationPanelBroker } from './conversationPanelBroker'
import {
  conversationGlowTabsStorage,
  conversationPanelLocalStateStorage,
  conversationPanelSelectionsStorage,
  conversationPanelViewsStorage,
  requestedConversationStorage,
  runningConversationsStorage,
} from './conversationPanelStorage'
import { getAgentServerUrl } from './helpers'
import { streamFetch } from './streamFetch'
import { isSidePanelOpen, openSidePanel } from './toggleSidePanel'

/** Binds the broker's narrow effects to extension APIs in the background realm. */
export function createConversationPanelBroker(): ConversationPanelBroker {
  return new ConversationPanelBroker({
    resolveServerUrl: getAgentServerUrl,
    identify: thisWorker,
    fetch: (input, init) => fetch(input, init),
    fetchStream: streamFetch,
    getTab: (tabId) => chrome.tabs.get(tabId),
    listTabs: () => chrome.tabs.query({}),
    isPanelOpen: (tabId) => isSidePanelOpen(tabId).catch(() => false),
    readSelections: () => conversationPanelSelectionsStorage.getValue(),
    readLocalState: () => conversationPanelLocalStateStorage.getValue(),
    writeLocalState: (state) =>
      conversationPanelLocalStateStorage.setValue(state),
    requestConversation: async (tabId, conversationId) => {
      await requestedConversationStorage.setValue({
        tabId,
        conversationId,
        at: Date.now(),
      })
    },
    getFocusedWindowId: async () => {
      try {
        return (await chrome.windows.getLastFocused()).id
      } catch {
        return undefined
      }
    },
    openPanel: async (target) => {
      const result = await openSidePanel(target)
      if (!result.opened)
        throw new Error(`Panel did not open for tab ${target.tabId}`)
    },
    readViews: () => conversationPanelViewsStorage.getValue(),
    writeViews: (views) => conversationPanelViewsStorage.setValue(views),
    readGlow: () => conversationGlowTabsStorage.getValue(),
    writeGlow: (glow) => conversationGlowTabsStorage.setValue(glow),
    writeRunning: (running) => runningConversationsStorage.setValue(running),
    onScheduleChange: bumpScheduleRevision,
    sendGlow: (tabId, message) => {
      chrome.tabs.sendMessage(tabId, message).catch(() => undefined)
    },
    hasShownConfetti: () => firstRunConfettiShownStorage.getValue(),
    markConfettiShown: () => firstRunConfettiShownStorage.setValue(true),
    reportError: (error, context) => {
      // biome-ignore lint/suspicious/noConsole: MV3 background failures otherwise have no durable diagnostic surface.
      console.warn('[conversation-panel-broker]', context, error)
    },
  })
}
