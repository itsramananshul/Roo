import { registerDiagnostics } from '@roo/diagnostics/extension'
import { storage } from '@wxt-dev/storage'
import { installAppKey } from '@/lib/browser/appKey'
import { Capabilities } from '@/lib/browser/capabilities'
import { createConversationPanelBroker } from '@/lib/browser/conversationPanelBroker.browser'
import {
  conversationActiveTabsStorage,
  moveConversationForTab,
} from '@/lib/browser/conversationPanelStorage'
import {
  getAgentServerUrl,
  getHealthCheckUrl,
  getMcpServerUrl,
} from '@/lib/browser/helpers'
import {
  movePanelDraft,
  removePanelDraft,
} from '@/lib/browser/panelDraftStorage'
import {
  initializeSidePanelOptions,
  openSidePanel,
  preparePanelInFront,
  toggleSidePanel,
} from '@/lib/browser/toggleSidePanel'
import { checkAndShowChangelog } from '@/lib/changelog/changelog-notifier'
import { fetchMcpTools } from '@/lib/mcp/client'
import {
  onRuntimeMessage,
  RuntimeMessageType,
} from '@/lib/messaging/runtime/runtimeMessages'
import { onServerMessage } from '@/lib/messaging/server/serverMessages'
import { onOpenSidePanelWithSearch } from '@/lib/messaging/sidepanel/openSidepanelWithSearch'
import { searchActionsStorage } from '@/lib/search-actions/searchActionsStorage'
import { stopAgentRun } from '@/lib/stop-agent/stop-agent-run'
import { stopAgentStorage } from '@/lib/stop-agent/stop-agent-storage'
import { askUserNotifications } from './askUserNotifications'
import { browsingMemoryCapture } from './browsingMemoryCapture'
import { pageWatchNotifications } from './pageWatchNotifications'
import { scheduledJobRuns } from './scheduledJobRuns'
import { selectedText } from './selectedText'
import { updateChecks } from './updateChecks'
import { voicePushToTalk } from './voicePushToTalk'

const RETIRED_STORAGE_KEYS = [
  // The unshipped Tool Approvals feature.
  'local:tool-approval-config',
  'local:pending-tool-approvals',
  'local:approval-responses',
  'local:tool-execution-log',
  // Mirrored the selected chat target, which the server now holds alone.
  'local:sidepanel-chat-target-selection',
] as const

/** Drops state belonging to features that no longer read it. */
const cleanupRetiredStorage = async () => {
  await storage.removeItems([...RETIRED_STORAGE_KEYS])
}

export default defineBackground(() => {
  installAppKey()
  registerDiagnostics('browseros', getAgentServerUrl)
  // One background broker owns the long-lived server subscription and all
  // panel-routing effects; individual React panels can come and go freely.
  const conversationPanelBroker = createConversationPanelBroker()
  void conversationPanelBroker.start()

  // Remember each window's active tab so closing a background tab is told
  // apart from closing the tab in front. Serialized in session storage so a
  // worker suspended between activations still knows the tab in front.
  let activeTabsWork: Promise<void> = Promise.resolve()
  const withActiveTabs = (task: () => Promise<void>): Promise<void> => {
    activeTabsWork = activeTabsWork.then(task, task)
    return activeTabsWork
  }
  const rememberActiveTab = (windowId?: number, tabId?: number) => {
    if (windowId === undefined || tabId === undefined) return
    void withActiveTabs(async () => {
      const active = await conversationActiveTabsStorage.getValue()
      const key = String(windowId)
      if (active[key] === tabId) return
      await conversationActiveTabsStorage.setValue({ ...active, [key]: tabId })
    }).catch(() => undefined)
  }
  void withActiveTabs(async () => {
    const stored = await conversationActiveTabsStorage.getValue()
    const tabs = await chrome.tabs.query({})
    const next = { ...stored }
    let changed = false
    const windows = new Set<string>()
    for (const tab of tabs) {
      if (tab.windowId === undefined) continue
      const key = String(tab.windowId)
      windows.add(key)
      if (tab.active && tab.id !== undefined && next[key] === undefined) {
        next[key] = tab.id
        changed = true
      }
    }
    for (const key of Object.keys(next)) {
      if (windows.has(key)) continue
      delete next[key]
      changed = true
    }
    if (changed) await conversationActiveTabsStorage.setValue(next)
  }).catch(() => undefined)

  // Registration never opens a panel. Per-tab URLs let panels opened by the
  // native Alt+A shortcut identify their owner without following tab switches.
  // Only the tab in front needs one, see preparePanelInFront.
  const preparePanel = (tabId: number) => {
    void preparePanelInFront(tabId).catch(() => undefined)
  }
  void initializeSidePanelOptions()
    .then(async () => {
      for (const tab of await chrome.tabs.query({ active: true })) {
        if (tab.id !== undefined) preparePanel(tab.id)
      }
    })
    .catch(() => undefined)
  chrome.tabs.onCreated.addListener((tab) => {
    if (!tab.active) return
    if (tab.id !== undefined) preparePanel(tab.id)
    rememberActiveTab(tab.windowId, tab.id)
  })
  // A discarded or prerendered tab reloads under a new id. Its own panel
  // registration, remembered chat and server routing follow it there.
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    void chrome.tabs
      .get(addedTabId)
      .then((tab) => tab.active && preparePanel(addedTabId))
      .catch(() => undefined)
    void withActiveTabs(async () => {
      const active = await conversationActiveTabsStorage.getValue()
      const next = { ...active }
      let changed = false
      for (const [key, tabId] of Object.entries(active)) {
        if (tabId !== removedTabId) continue
        next[key] = addedTabId
        changed = true
      }
      if (changed) await conversationActiveTabsStorage.setValue(next)
    }).catch(() => undefined)
    void moveConversationForTab(removedTabId, addedTabId).catch(() => undefined)
    void movePanelDraft(removedTabId, addedTabId).catch(() => undefined)
    void conversationPanelBroker
      .replaceTab(addedTabId, removedTabId)
      .catch(() => undefined)
  })
  // A finished load replaced the page and its glow overlay; relight it when
  // the agent is still working in that tab.
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url) {
      void conversationPanelBroker
        .noteTabUpdated(tabId, changeInfo.url, tab.windowId)
        .catch(() => undefined)
    }
    if (changeInfo.status !== 'complete') return
    void conversationPanelBroker
      .noteTabReady(tabId, tab.windowId, tab.url)
      .catch(() => undefined)
    void conversationPanelBroker.refreshGlow(tabId).catch(() => undefined)
  })
  // A chat that is open moves with the user to the run's own tab.
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    preparePanel(tabId)
    rememberActiveTab(windowId, tabId)
    void conversationPanelBroker
      .noteTabActivated(tabId, windowId)
      .catch(() => undefined)
  })
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return
    void conversationPanelBroker
      .noteWindowFocused(windowId)
      .catch(() => undefined)
  })
  chrome.sidePanel.onOpened?.addListener((info) => {
    if (info.tabId === undefined) return
    void conversationPanelBroker
      .notePanelOpened(info.tabId)
      .catch(() => undefined)
  })
  chrome.sidePanel.onClosed?.addListener((info) => {
    if (info.tabId === undefined) return
    void conversationPanelBroker
      .notePanelClosing(info.tabId, info.windowId)
      .catch(() => undefined)
  })

  Capabilities.initialize().catch(() => null)

  scheduledJobRuns()
  updateChecks()
  pageWatchNotifications()
  askUserNotifications()
  browsingMemoryCapture()
  voicePushToTalk()
  selectedText()

  chrome.action.onClicked.addListener(async (tab) => {
    if (typeof tab.id === 'number' && typeof tab.windowId === 'number') {
      await toggleSidePanel({ tabId: tab.id, windowId: tab.windowId })
    }
  })

  onOpenSidePanelWithSearch('open', async (messageData) => {
    const currentTabsList = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    })
    const currentTab = currentTabsList?.[0]
    if (
      typeof currentTab?.id === 'number' &&
      typeof currentTab.windowId === 'number'
    ) {
      const { opened } = await openSidePanel({
        tabId: currentTab.id,
        windowId: currentTab.windowId,
      })

      if (opened) {
        setTimeout(() => {
          searchActionsStorage.setValue(messageData.data)
        }, 500)
      }
    }
  })

  chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === chrome.runtime.OnInstalledReason.INSTALL) {
      initializeSidePanelOptions().catch(() => null)
    }

    if (details.reason === chrome.runtime.OnInstalledReason.UPDATE) {
      cleanupRetiredStorage().catch(() => null)
      checkAndShowChangelog().catch(() => null)
    }
  })

  // The glow content script asks on every page start: a page that commits
  // after its tab became working missed the push and would stay dark.
  onRuntimeMessage(
    RuntimeMessageType.getWorkingConversation,
    async ({ sender }) => {
      const tabId = sender.tab?.id
      if (tabId === undefined) return {}
      return {
        conversationId:
          await conversationPanelBroker.workingConversation(tabId),
      }
    },
  )

  onRuntimeMessage(
    RuntimeMessageType.leaveHomeChat,
    async ({ data, sender }) => {
      const tabId = sender.tab?.id
      if (tabId === undefined) return
      await conversationPanelBroker.leaveHomeChat(tabId, data.conversationId)
    },
  )

  onRuntimeMessage(RuntimeMessageType.leavePanelChat, async ({ data }) => {
    await conversationPanelBroker.leavePanelChat(
      data.tabId,
      data.conversationId,
    )
  })

  onRuntimeMessage(RuntimeMessageType.stopAgent, async ({ data }) => {
    await stopAgentRun(data.conversationId, {
      tellViews: (signal) => stopAgentStorage.setValue(signal),
      resolveServerUrl: getAgentServerUrl,
    })
  })

  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    void removePanelDraft(tabId).catch(() => undefined)
    void withActiveTabs(async () => {
      const active = await conversationActiveTabsStorage.getValue()
      const key =
        removeInfo.windowId === undefined
          ? undefined
          : String(removeInfo.windowId)
      const wasActive = key !== undefined && active[key] === tabId
      if (removeInfo.isWindowClosing && key !== undefined && key in active) {
        const next = { ...active }
        delete next[key]
        await conversationActiveTabsStorage.setValue(next)
      }
      void conversationPanelBroker
        .removeTab(tabId, removeInfo.windowId, wasActive)
        .catch(() => undefined)
    }).catch(() => undefined)
  })

  onServerMessage('checkHealth', async () => {
    try {
      const url = await getHealthCheckUrl()
      const response = await fetch(url)
      return { healthy: response.ok }
    } catch {
      return { healthy: false }
    }
  })

  onServerMessage('fetchMcpTools', async () => {
    try {
      const url = await getMcpServerUrl()
      const tools = await fetchMcpTools(url)
      return { tools }
    } catch (err) {
      return {
        tools: [],
        error: err instanceof Error ? err.message : 'Failed to fetch tools',
      }
    }
  })
})
