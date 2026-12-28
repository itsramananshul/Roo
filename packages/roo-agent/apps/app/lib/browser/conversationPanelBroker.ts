import {
  type ConversationPanelAssignment,
  type ConversationPanelAssignments,
  ConversationPanelAssignmentsSchema,
  type ConversationRunning,
} from '@roo/shared/schemas/conversation-panels'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import type { GlowMessage } from '@/entrypoints/glow.content/GlowMessage'
import type { ThisWorker } from '../schedules/thisWorker'
import type {
  ConversationGlowTabs,
  ConversationPanelLocalState,
  ConversationPanelSelections,
  ConversationPanelViews,
} from './conversationPanelStorage'
import { stallGuard, watchActivity } from './streamKeepalive'

export interface ConversationPanelBrokerErrorContext {
  phase: 'stream' | 'open-panel' | 'completion-effect' | 'glow'
  tabId?: number
}

export interface ConversationPanelBrokerDeps {
  resolveServerUrl(): Promise<string>
  /**
   * Who this worker is. The server takes the panel stream as the sign that it
   * is alive, and gives its scheduled runs to another profile when it ends.
   */
  identify?(): Promise<ThisWorker>
  fetch(input: string, init: RequestInit): Promise<Response>
  /** For the panel stream, which stays open (see streamFetch.ts). */
  fetchStream(input: string, init: RequestInit): Promise<Response>
  getTab(
    tabId: number,
  ): Promise<{ id?: number; windowId: number; url?: string }>
  openPanel(target: { tabId: number; windowId: number }): Promise<void>
  /** All open tabs, for following a chat into the tab the user is shown. */
  listTabs?(): Promise<PanelTabInfo[]>
  /** Whether the tab's own side panel is open right now. */
  isPanelOpen?(tabId: number): Promise<boolean>
  /** The conversation each tab's panel last showed. */
  readSelections?(): Promise<ConversationPanelSelections>
  /** Local close/open/worked bookkeeping, kept across worker restarts. */
  readLocalState?(): Promise<ConversationPanelLocalState>
  writeLocalState?(state: ConversationPanelLocalState): Promise<void>
  /** Asks a newly opened panel to show this conversation. */
  requestConversation?(tabId: number, conversationId: string): Promise<void>
  /** The window in focus, so background windows are not opened. */
  getFocusedWindowId?(): Promise<number | undefined>
  readViews(): Promise<ConversationPanelViews>
  writeViews(views: ConversationPanelViews): Promise<void>
  /** Persisted glow state; without it the glow table lives in memory only. */
  readGlow?(): Promise<ConversationGlowTabs>
  writeGlow?(glow: ConversationGlowTabs): Promise<void>
  /**
   * Publishes the conversations with a run in flight to views, written only
   * when the set changes (heartbeats repeat it every few seconds).
   */
  writeRunning?(running: ConversationRunning[]): Promise<void>
  /**
   * The server may have changed the scheduled runs by itself: on each new
   * connection, as nobody listened before, and whenever it says so.
   */
  onScheduleChange?(): Promise<void>
  sendGlow(tabId: number, message: GlowMessage): Promise<void> | void
  hasShownConfetti(): Promise<boolean>
  markConfettiShown(): Promise<void>
  reportError?(
    error: unknown,
    context: ConversationPanelBrokerErrorContext,
  ): void
  wait?(milliseconds: number, signal: AbortSignal): Promise<void>
  /**
   * How long the panel stream may deliver nothing before it is treated as
   * dead and reconnected. The server heartbeats every 5 s; a half-open socket
   * (sleep, network change) never ends the read on its own.
   */
  streamStallMs?: number
}

/**
 * Bridges server conversation state into browser UI routing. It is the only
 * extension component that opens panels or mutates tab-to-conversation state;
 * React panels merely render the mapping it publishes.
 */
const MAX_RECENTLY_UNLIT = 100
const DEFAULT_STREAM_STALL_MS = 20_000
/**
 * A tab closing can close its panel a moment before the tab's own removal is
 * told; a close is judged only after that had time to arrive.
 */
const PANEL_CLOSE_SETTLE_MS = 80

export interface PanelTabInfo {
  id?: number
  windowId: number
  url?: string
  active?: boolean
  discarded?: boolean
}

export class ConversationPanelBroker {
  private views: ConversationPanelViews = {}
  /**
   * Glow follows the tabs a running run works in (the server's `workingTabs`),
   * not panel routing: the tab a message was sent from glows only once the
   * agent actually works there, and a tab from an earlier turn not at all.
   */
  private glow: ConversationGlowTabs = {}
  private running: ConversationRunning[] = []
  /** The running set last written; undefined until the first write. */
  private writtenRunning: string | undefined
  /**
   * Tabs recently switched off, with the conversation that lit them, so a
   * later load can repeat an "off" the page may have missed (it was loading
   * when the message went out). Memory only, and bounded.
   */
  private readonly recentlyUnlit = new Map<number, string>()
  private loadPromise: Promise<void> | undefined
  private loopPromise: Promise<void> | undefined
  private connectAbort: AbortController | undefined
  private stopped = true
  private reconciliation: Promise<void> = Promise.resolve()
  private readonly closedTabs = new Set<number>()
  /** Tabs whose panel just closed, with the closes not judged yet. */
  private readonly closingPanels = new Map<number, number>()
  /**
   * The chats each home page has left. The tab's address and routing may still
   * name one for a moment and must not bring it back.
   */
  private readonly leftHomeChats = new Map<number, Set<string>>()
  private readonly failedOpens = new Map<
    string,
    { conversationId: string; url: string }
  >()
  private localState: ConversationPanelLocalState = emptyLocalState()
  private selections: ConversationPanelSelections = {}
  private lastTabRemoval: { at: number; windowId?: number } | undefined
  private interactiveScanKey: string | undefined
  /** A closed tab is being removed; its panels in front come back after it. */
  private isRemovingTab = false

  constructor(private readonly deps: ConversationPanelBrokerDeps) {}

  start(): Promise<void> {
    if (this.loopPromise) return this.loopPromise
    this.stopped = false
    this.loopPromise = this.runReconnectLoop().finally(() => {
      this.loopPromise = undefined
    })
    return this.loopPromise
  }

  stop(): void {
    this.stopped = true
    this.connectAbort?.abort()
  }

  /** Makes local storage and browser effects match one complete assignment set. */
  reconcile(assignments: ConversationPanelAssignments): Promise<void> {
    const next = this.reconciliation
      .catch(() => undefined)
      .then(() => this.applyAssignments(assignments))
    this.reconciliation = next
    return next
  }

  /** Remove closed tabs locally and on the server, without stopping their agent. */
  async removeTab(
    tabId: number,
    windowId?: number,
    wasActive = false,
  ): Promise<void> {
    this.lastTabRemoval = { at: Date.now(), windowId }
    this.closedTabs.add(tabId)
    this.leftHomeChats.delete(tabId)
    this.failedOpens.delete(String(tabId))
    let closed: string[] = []
    const cleaned = this.enqueue(async () => {
      // A tab-close event can wake a cold worker before the SSE connection.
      // Load retained open receipts before constructing the remaining table.
      await this.ensureLoaded()
      await this.currentSelections()
      const key = String(tabId)
      closed = this.shownChatsOf(key)
      const view = this.views[key]
      const openEntry = this.localState.open[key]
      const homeConversation = this.localState.homeChats[key]
      const conversationId =
        homeConversation ??
        this.selections[key] ??
        view?.conversationId ??
        openEntry?.conversationId
      const showedChat = Boolean(openEntry || homeConversation)
      const localChanged = this.forgetTabInLocalState(tabId)
      if (localChanged) await this.deps.writeLocalState?.(this.localState)

      this.isRemovingTab = true
      await this.applyAssignments({
        assignments: Object.values(this.views),
        workingTabs: Object.entries(this.glow).map(([id, lit]) => ({
          tabId: Number(id),
          ...lit,
        })),
        // A tab closing changes no run.
        runningConversations: this.running,
      }).finally(() => {
        this.isRemovingTab = false
      })

      if (!this.isInteractive()) return
      const tabs = await this.safeListTabs()
      const front = tabs.find(
        (tab) =>
          tab.id !== undefined &&
          tab.id !== tabId &&
          tab.active === true &&
          (windowId === undefined || tab.windowId === windowId),
      )
      if (front?.id === undefined) return
      const frontKey = String(front.id)
      const frontShown =
        this.selections[frontKey] ??
        this.views[frontKey]?.conversationId ??
        this.localState.open[frontKey]?.conversationId
      // A background tab closing must not open its chat in the user's front
      // tab. It can still close that front tab's native panel as a side
      // effect; restore only the front tab's own chat in that case.
      const isFrontOpen = this.localState.open[frontKey] !== undefined
      if (isFrontOpen && (!frontShown || this.isRooPage(front))) {
        // A new chat, maybe with a message begun in it, stays that chat.
        await this.restoreOpenPanel(front)
      } else if (wasActive) {
        if (showedChat && conversationId) {
          // A panel in front that showed another chat keeps its own chat.
          await this.openChatInTab(front.id, frontShown ?? conversationId, {
            tab: front,
            tabRemoved: true,
          })
        }
      } else {
        await this.bringBackPanel(front)
      }
    })
    await cleaned
    // Read after the panel has moved on to the tab that is now in front.
    const shown = await this.enqueue(() => this.chatsInOtherTabs(tabId))
    const serverUrl = await this.deps.resolveServerUrl()
    const response = await this.deps.fetch(
      `${serverUrl}/chat/panels/${tabId}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ closed, shown }),
      },
    )
    if (!response.ok)
      throw new Error(`Panel cleanup failed (${response.status})`)
  }

  /** The chats a tab's panel or page showed last. */
  private shownChatsOf(key: string): string[] {
    const chats = [
      this.localState.homeChats[key],
      this.selections[key],
      this.views[key]?.conversationId,
      this.localState.open[key]?.conversationId,
      this.localState.pendingOpen[key],
    ]
    return [...new Set(chats.filter((id) => id !== undefined))]
  }

  /**
   * Every chat the user can still get to in another open tab. The server ends
   * an incognito chat that is in none, so any doubt counts as shown.
   */
  private async chatsInOtherTabs(closedTabId: number): Promise<string[]> {
    await this.currentSelections()
    const { homeChats, open, pendingOpen, worked } = this.localState
    const keys = new Set(
      [
        homeChats,
        open,
        pendingOpen,
        worked,
        this.selections,
        this.views,
        this.glow,
      ].flatMap((table) => Object.keys(table)),
    )
    keys.delete(String(closedTabId))
    const chats = new Set<string>()
    try {
      const tabs = await this.deps.listTabs?.()
      if (tabs) {
        const openTabs = new Set(tabs.map((tab) => String(tab.id)))
        for (const key of keys) if (!openTabs.has(key)) keys.delete(key)
        for (const tab of tabs) {
          const named = conversationIdFromHomeUrl(tab.url)
          if (named && tab.id !== closedTabId) chats.add(named)
        }
      }
    } catch {
      // Without the list each known tab may still be open.
    }
    for (const key of keys) {
      for (const id of this.shownChatsOf(key)) chats.add(id)
      for (const id of [worked[key], this.glow[key]?.conversationId])
        if (id) chats.add(id)
    }
    return [...chats]
  }

  /** A tab replaced by the browser keeps its panel routing and glow under the new id. */
  async replaceTab(addedTabId: number, removedTabId: number): Promise<void> {
    if (addedTabId === removedTabId) return
    // Putting a background tab to sleep replaces it, and closes the panel of
    // the tab in front a moment before. That was not the user.
    const removal: { at: number; windowId?: number } = { at: Date.now() }
    this.lastTabRemoval = removal
    // A panel closed in another window meanwhile was the user. The window is
    // known before a close is judged.
    void this.safeGetTab(addedTabId).then((tab) => {
      removal.windowId = tab?.windowId
    })
    const work = this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      const removedKey = String(removedTabId)
      const addedKey = String(addedTabId)
      const removedView = this.views[removedKey]
      const oldOpen = this.localState.open[removedKey]
      const oldHome = this.localState.homeChats[removedKey]
      const shownConversation =
        oldHome ??
        this.selections[removedKey] ??
        removedView?.conversationId ??
        oldOpen?.conversationId
      const wasShowing = Boolean(oldOpen || oldHome)
      this.moveTabInLocalState(removedTabId, addedTabId)
      // The replacement tab's native panel starts closed; openChatInTab
      // reopens it when the old tab was showing the chat.
      delete this.localState.open[addedKey]
      await this.deps.writeLocalState?.(this.localState)

      if (removedView) {
        const nextViews = {
          ...this.views,
          [addedKey]: { ...removedView, tabId: addedTabId },
        }
        delete nextViews[removedKey]
        await this.deps.writeViews(nextViews)
        this.views = nextViews
      }
      const glow = this.glow[removedKey]
      if (glow) {
        const nextGlow = { ...this.glow, [addedKey]: glow }
        delete nextGlow[removedKey]
        await this.deps.writeGlow?.(nextGlow)
        this.glow = nextGlow
      }
      const unlit = this.recentlyUnlit.get(removedTabId)
      if (unlit !== undefined) {
        this.recentlyUnlit.delete(removedTabId)
        this.recentlyUnlit.set(addedTabId, unlit)
      }
      const left = this.leftHomeChats.get(removedTabId)
      if (left) {
        this.leftHomeChats.delete(removedTabId)
        this.leftHomeChats.set(addedTabId, left)
      }
      this.failedOpens.delete(removedKey)
      this.failedOpens.delete(addedKey)
      // Assignments already in flight carry the old id and must not bring it back.
      this.closedTabs.add(removedTabId)
      this.closedTabs.delete(addedTabId)
      if (this.isInteractive()) {
        const tabs = await this.safeListTabs()
        const added = tabs.find((tab) => tab.id === addedTabId)
        const front = tabs.find(
          (tab) =>
            tab.active === true &&
            tab.id !== addedTabId &&
            tab.windowId === added?.windowId,
        )
        if (front) await this.bringBackPanel(front)
      }
      const serverUrl = await this.deps.resolveServerUrl()
      const response = await this.deps.fetch(
        `${serverUrl}/chat/panels/replace`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fromTabId: removedTabId,
            toTabId: addedTabId,
          }),
        },
      )
      if (!response.ok)
        throw new Error(`Panel replace failed (${response.status})`)
      if (wasShowing && shownConversation && this.isInteractive()) {
        const addedTab = await this.safeGetTab(addedTabId)
        if (addedTab?.active && !addedTab.discarded) {
          await this.openChatInTab(addedTabId, shownConversation, {
            tab: addedTab,
          })
        } else {
          this.localState.pendingOpen[addedKey] = shownConversation
          await this.deps.writeLocalState?.(this.localState)
        }
      }
    })
    this.reconciliation = work
    await work
  }

  /** The user switched to a tab; follow a chat that is open in another tab. */
  noteTabActivated(tabId: number, _windowId: number): Promise<void> {
    if (!this.isInteractive()) return Promise.resolve()
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      if (await this.resumePendingOpen(tabId)) return
      await this.maybeOpenForTab(tabId)
    })
  }

  /** A tab finished loading: finish a pending reopen after a tab replacement. */
  noteTabReady(tabId: number, _windowId: number, _url?: string): Promise<void> {
    if (!this.isInteractive()) return Promise.resolve()
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      this.failedOpens.delete(String(tabId))
      await this.resumePendingOpen(tabId)
    })
  }

  private async resumePendingOpen(tabId: number): Promise<boolean> {
    const key = String(tabId)
    const conversationId = this.localState.pendingOpen[key]
    if (!conversationId) return false
    const tab = await this.safeGetTab(tabId)
    if (!tab || tab.discarded) return false
    delete this.localState.pendingOpen[key]
    await this.deps.writeLocalState?.(this.localState)
    await this.openChatInTab(tabId, conversationId, { tab })
    return true
  }

  /** The user focused a window; its active tab may be a chat's tab. */
  noteWindowFocused(windowId: number): Promise<void> {
    if (!this.isInteractive()) return Promise.resolve()
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      const tabs = await this.safeListTabs()
      const active = tabs.find(
        (tab) =>
          tab.windowId === windowId && tab.active && tab.id !== undefined,
      )
      if (active?.id !== undefined) {
        if (await this.resumePendingOpen(active.id)) return
        await this.maybeOpenForTab(active.id, tabs)
      }
    })
  }

  /** A tab's URL changed; a home-page chat whose page becomes a website gets a panel. */
  noteTabUpdated(tabId: number, url: string, windowId?: number): Promise<void> {
    if (!this.isInteractive()) return Promise.resolve()
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      const key = String(tabId)
      this.failedOpens.delete(key)
      if (isHomeChatUrl(url)) {
        const named = conversationIdFromHomeUrl(url)
        // The user opened the chat again that this page had left.
        if (named) this.leftHomeChats.get(tabId)?.delete(named)
        const conversationId =
          named ??
          this.localState.homeChats[key] ??
          this.views[key]?.conversationId
        if (
          conversationId &&
          this.localState.homeChats[key] !== conversationId &&
          !this.hasLeftHomeChat(tabId, conversationId)
        ) {
          this.localState.homeChats[key] = conversationId
          await this.deps.writeLocalState?.(this.localState)
        }
        return
      }
      const homeConversation = this.localState.homeChats[key]
      if (isExtensionAppUrl(url)) {
        if (homeConversation) {
          delete this.localState.homeChats[key]
          await this.deps.writeLocalState?.(this.localState)
        }
        return
      }
      if (!homeConversation) return
      delete this.localState.homeChats[key]
      await this.deps.writeLocalState?.(this.localState)
      const tab = await this.safeGetTab(tabId)
      await this.openChatInTab(tabId, homeConversation, {
        tab: tab
          ? { ...tab, url }
          : {
              id: tabId,
              windowId: windowId ?? 0,
              url,
            },
      })
    })
  }

  /**
   * The home page in this tab no longer shows this chat. Only the page knows:
   * the server drops a tab's routing by itself while the chat is still shown.
   */
  leaveHomeChat(tabId: number, conversationId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const left = this.leftHomeChats.get(tabId) ?? new Set()
      this.leftHomeChats.set(tabId, left.add(conversationId))
      const key = String(tabId)
      if (this.localState.homeChats[key] !== conversationId) return
      delete this.localState.homeChats[key]
      await this.deps.writeLocalState?.(this.localState)
    })
  }

  /**
   * The side panel of this tab left this chat for an empty one. The browser
   * can close the panel together with another tab, so nothing that says what
   * comes back may name the chat any more.
   */
  leavePanelChat(tabId: number, conversationId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const key = String(tabId)
      if (this.views[key]?.conversationId === conversationId) {
        const { [key]: _, ...views } = this.views
        await this.deps.writeViews(views)
        this.views = views
      }
      const shown = (await this.currentSelections())[key]
      const { open, pendingOpen } = this.localState
      // The receipt can name an even older chat: one picked from the history
      // is only in the selections. Without a chat of its own the panel is empty.
      const isEmpty = shown === undefined || shown === conversationId
      const clearsOpen = isEmpty && open[key]?.conversationId !== undefined
      const clearsPending = pendingOpen[key] === conversationId
      if (!clearsOpen && !clearsPending) return
      if (clearsOpen) open[key] = {}
      if (clearsPending) delete pendingOpen[key]
      await this.deps.writeLocalState?.(this.localState)
    })
  }

  private hasLeftHomeChat(tabId: number, conversationId: string): boolean {
    return this.leftHomeChats.get(tabId)?.has(conversationId) ?? false
  }

  /** The panel opened natively: remember it, and clear the close of its chats. */
  notePanelOpened(tabId: number): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      const key = String(tabId)
      this.failedOpens.delete(key)
      const existing = this.localState.open[key]?.conversationId
      const conversationId =
        this.selections[key] ?? this.views[key]?.conversationId ?? existing
      this.localState.open[key] = conversationId ? { conversationId } : {}
      for (const id of this.chatsOfTab(tabId, conversationId))
        delete this.localState.closed[panelClosedKey(tabId, id)]
      await this.deps.writeLocalState?.(this.localState)
    })
  }

  /**
   * The browser said a panel closed. Nothing opens it again by itself from this
   * moment on, while it is still open whether the user closed it.
   */
  async notePanelClosing(tabId: number, windowId?: number): Promise<void> {
    const closedAt = Date.now()
    this.closingPanels.set(tabId, (this.closingPanels.get(tabId) ?? 0) + 1)
    try {
      await new Promise((resolve) => setTimeout(resolve, PANEL_CLOSE_SETTLE_MS))
      await this.notePanelClosed(tabId, windowId, closedAt)
    } finally {
      const left = (this.closingPanels.get(tabId) ?? 1) - 1
      if (left > 0) this.closingPanels.set(tabId, left)
      else this.closingPanels.delete(tabId)
    }
    // An open held back meanwhile gets its turn, unless the user closed the
    // panel. In a background tab it waits until the user is back there.
    await this.enqueue(async () => {
      const tab = await this.safeGetTab(tabId)
      if (tab?.active) await this.resumePendingOpen(tabId)
    })
  }

  /** The panel closed natively: a user's close keeps this tab's chats closed in it. */
  notePanelClosed(
    tabId: number,
    windowId?: number,
    closedAt = Date.now(),
  ): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      await this.currentSelections()
      // Browser-initiated closes (tab gone or put to sleep) are not the user
      // dismissing the panel: keep the open receipt for removal/replacement.
      const tab = await this.safeGetTab(tabId)
      if (!tab || tab.discarded) return
      // Closing another tab in the window can close this tab's panel with it.
      const removal = this.lastTabRemoval
      if (
        removal &&
        Math.abs(closedAt - removal.at) < 200 &&
        (removal.windowId === undefined ||
          windowId === undefined ||
          removal.windowId === windowId)
      ) {
        this.lastTabRemoval = undefined
        return
      }
      // Another tab closing its panel can echo a close for this active tab
      // while its panel is still open; a real close leaves it closed.
      if (this.isInteractive() && (await this.isTabPanelOpen(tabId))) return
      const key = String(tabId)
      const conversationId =
        this.selections[key] ??
        this.views[key]?.conversationId ??
        this.localState.open[key]?.conversationId
      delete this.localState.open[key]
      delete this.localState.pendingOpen[key]
      for (const id of this.chatsOfTab(tabId, conversationId))
        this.localState.closed[panelClosedKey(tabId, id)] = true
      await this.deps.writeLocalState?.(this.localState)
    })
  }

  /** The chat a tab's panel shows and every chat that could open it by itself. */
  private chatsOfTab(tabId: number, shown: string | undefined): Set<string> {
    const key = String(tabId)
    const chats = [
      shown,
      this.views[key]?.conversationId,
      this.glow[key]?.conversationId,
      this.localState.worked[key],
    ]
    return new Set(chats.filter((id) => id !== undefined))
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.reconciliation.catch(() => undefined).then(() => task())
    this.reconciliation = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private isInteractive(): boolean {
    return Boolean(this.deps.listTabs && this.deps.isPanelOpen)
  }

  private async currentSelections(): Promise<ConversationPanelSelections> {
    if (this.deps.readSelections) {
      try {
        this.selections = await this.deps.readSelections()
      } catch {
        // Keep the last known selections.
      }
    }
    return this.selections
  }

  private async safeListTabs(): Promise<PanelTabInfo[]> {
    try {
      return (await this.deps.listTabs?.()) ?? []
    } catch {
      return []
    }
  }

  private async safeGetTab(tabId: number): Promise<PanelTabInfo | undefined> {
    try {
      return await this.deps.getTab(tabId)
    } catch {
      return undefined
    }
  }

  private async isTabPanelOpen(tabId: number): Promise<boolean> {
    try {
      return (await this.deps.isPanelOpen?.(tabId)) ?? false
    } catch {
      return false
    }
  }

  private forgetTabInLocalState(tabId: number): boolean {
    const key = String(tabId)
    let changed = false
    if (key in this.localState.open) {
      delete this.localState.open[key]
      changed = true
    }
    if (key in this.localState.worked) {
      delete this.localState.worked[key]
      changed = true
    }
    if (key in this.localState.homeChats) {
      delete this.localState.homeChats[key]
      changed = true
    }
    if (key in this.localState.pendingOpen) {
      delete this.localState.pendingOpen[key]
      changed = true
    }
    for (const closedKey of Object.keys(this.localState.closed)) {
      if (closedKey.startsWith(`${tabId}:`)) {
        delete this.localState.closed[closedKey]
        changed = true
      }
    }
    return changed
  }

  private moveTabInLocalState(fromTabId: number, toTabId: number): void {
    const fromKey = String(fromTabId)
    const toKey = String(toTabId)
    if (fromKey in this.localState.worked) {
      this.localState.worked[toKey] = this.localState.worked[fromKey]
      delete this.localState.worked[fromKey]
    }
    if (fromKey in this.localState.homeChats) {
      this.localState.homeChats[toKey] = this.localState.homeChats[fromKey]
      delete this.localState.homeChats[fromKey]
    }
    if (fromKey in this.localState.pendingOpen) {
      this.localState.pendingOpen[toKey] = this.localState.pendingOpen[fromKey]
      delete this.localState.pendingOpen[fromKey]
    }
    if (fromKey in this.localState.open) {
      delete this.localState.open[fromKey]
    }
    for (const closedKey of Object.keys(this.localState.closed)) {
      if (!closedKey.startsWith(`${fromTabId}:`)) continue
      const conversationId = closedKey.slice(`${fromTabId}:`.length)
      delete this.localState.closed[closedKey]
      this.localState.closed[panelClosedKey(toTabId, conversationId)] = true
    }
  }

  private isShowingHomeChat(tab: PanelTabInfo): boolean {
    if (!isHomeChatUrl(tab.url)) return false
    if (tab.id === undefined) return true
    return !this.views[String(tab.id)]?.autoOpenId
  }

  /** The start page and Roo's own pages: no chat opens a panel there by itself. */
  private isRooPage(tab: PanelTabInfo): boolean {
    return this.isShowingHomeChat(tab) || isExtensionAppUrl(tab.url)
  }

  private async tabShowsConversation(
    tab: PanelTabInfo,
  ): Promise<string | undefined> {
    if (tab.id === undefined) return undefined
    const key = String(tab.id)
    if (this.isShowingHomeChat(tab)) {
      const shown =
        conversationIdFromHomeUrl(tab.url) ??
        this.localState.homeChats[key] ??
        this.views[key]?.conversationId
      return shown && this.hasLeftHomeChat(tab.id, shown) ? undefined : shown
    }
    if (await this.isTabPanelOpen(tab.id)) {
      return (
        this.selections[key] ??
        this.views[key]?.conversationId ??
        this.localState.open[key]?.conversationId
      )
    }
    return undefined
  }

  private async maybeOpenForTab(
    tabId: number,
    knownTabs?: PanelTabInfo[],
  ): Promise<void> {
    const tabs = knownTabs ?? (await this.safeListTabs())
    const target = tabs.find((tab) => tab.id === tabId)
    if (!target || this.isShowingHomeChat(target)) return
    const key = String(tabId)
    // Closing the other tab may have closed a panel with a new chat here. That
    // one is restored next, so no other chat may take its place. At any other
    // time an empty receipt can be left over from a tab that was asleep.
    const receipt = this.localState.open[key]
    if (
      this.isRemovingTab &&
      receipt &&
      !receipt.conversationId &&
      !this.selections[key]
    )
      return
    const owned = new Set<string>()
    const view = this.views[key]
    if (view) owned.add(view.conversationId)
    const glow = this.glow[key]
    if (glow) owned.add(glow.conversationId)
    const worked = this.localState.worked[key]
    if (worked) owned.add(worked)
    if (owned.size === 0) return
    const visible = new Set<string>()
    for (const tab of tabs) {
      if (tab.id === undefined || tab.id === tabId) continue
      const shown = await this.tabShowsConversation(tab)
      if (shown) visible.add(shown)
    }
    for (const conversationId of owned) {
      if (visible.has(conversationId)) {
        await this.openChatInTab(tabId, conversationId, { tab: target })
        return
      }
    }
  }

  private async maybeOpenActiveTabs(): Promise<void> {
    const tabs = await this.safeListTabs()
    let focusedWindowId: number | undefined
    try {
      focusedWindowId = await this.deps.getFocusedWindowId?.()
    } catch {}
    for (const tab of tabs) {
      if (!tab.active || tab.id === undefined) continue
      if (focusedWindowId !== undefined && tab.windowId !== focusedWindowId)
        continue
      await this.maybeOpenForTab(tab.id, tabs)
    }
  }

  private async rememberWorkedAndHomeChats(
    assignments: ConversationPanelAssignments,
    views: ConversationPanelViews,
  ): Promise<boolean> {
    let changed = false
    for (const working of assignments.workingTabs ?? []) {
      if (this.closedTabs.has(working.tabId)) continue
      const key = String(working.tabId)
      if (this.localState.worked[key] !== working.conversationId) {
        this.localState.worked[key] = working.conversationId
        changed = true
      }
    }
    for (const [key, view] of Object.entries(views)) {
      if (this.localState.homeChats[key] === view.conversationId) continue
      const tab = await this.safeGetTab(Number(key))
      if (tab && isHomeChatUrl(tab.url) && !this.views[key]?.autoOpenId) {
        const conversationId =
          conversationIdFromHomeUrl(tab.url) ?? view.conversationId
        if (this.localState.homeChats[key] === conversationId) continue
        if (this.hasLeftHomeChat(Number(key), conversationId)) continue
        this.localState.homeChats[key] = conversationId
        changed = true
      }
    }
    return changed
  }

  /** Opens a panel again that the browser closed along with another tab. */
  private async bringBackPanel(tab: PanelTabInfo): Promise<void> {
    if (tab.id === undefined) return
    const key = String(tab.id)
    if (!this.localState.open[key]) return
    const shown =
      this.selections[key] ??
      this.views[key]?.conversationId ??
      this.localState.open[key]?.conversationId
    if (shown && !this.isRooPage(tab))
      await this.openChatInTab(tab.id, shown, { tab, tabRemoved: true })
    else await this.restoreOpenPanel(tab)
  }

  private async restoreOpenPanel(tab: PanelTabInfo): Promise<void> {
    if (tab.id === undefined) return
    if (await this.isTabPanelOpen(tab.id)) return
    const key = String(tab.id)
    try {
      await this.deps.openPanel({ tabId: tab.id, windowId: tab.windowId })
      this.failedOpens.delete(key)
    } catch (error) {
      delete this.localState.open[key]
      await this.deps.writeLocalState?.(this.localState)
      this.failedOpens.set(key, { conversationId: '', url: tab.url ?? '' })
      this.reportError(error, { phase: 'open-panel', tabId: tab.id })
    }
  }

  private async openChatInTab(
    tabId: number,
    conversationId: string,
    options: {
      tab?: PanelTabInfo | { id: number; windowId: number; url?: string }
      /** Another tab closing took this panel with it, so its close is no choice. */
      tabRemoved?: boolean
    } = {},
  ): Promise<void> {
    if (this.localState.closed[panelClosedKey(tabId, conversationId)]) return
    const tab = options.tab ?? (await this.safeGetTab(tabId))
    if (!tab || this.isRooPage(tab)) return
    if (await this.isTabPanelOpen(tabId)) return
    const key = String(tabId)
    if (this.closingPanels.has(tabId) && !options.tabRemoved) {
      this.localState.pendingOpen[key] = conversationId
      await this.deps.writeLocalState?.(this.localState)
      return
    }
    const failed = this.failedOpens.get(key)
    if (
      failed &&
      failed.conversationId === conversationId &&
      failed.url === (tab.url ?? '')
    ) {
      return
    }
    if (this.views[key]?.conversationId !== conversationId) {
      try {
        await this.deps.requestConversation?.(tabId, conversationId)
      } catch (error) {
        this.reportError(error, { phase: 'open-panel', tabId })
        return
      }
    }
    this.localState.open[key] = { conversationId }
    delete this.localState.pendingOpen[key]
    await this.deps.writeLocalState?.(this.localState)
    try {
      await this.deps.openPanel({
        tabId,
        windowId: tab.windowId,
      })
      this.failedOpens.delete(key)
    } catch (error) {
      delete this.localState.open[key]
      await this.deps.writeLocalState?.(this.localState)
      this.failedOpens.set(key, {
        conversationId,
        url: tab.url ?? '',
      })
      // The tab may have closed or native registration may have failed. Never
      // convert an uncertain result into a recurring instruction to reopen.
      this.reportError(error, {
        phase: 'open-panel',
        tabId,
      })
    }
  }

  private async applyAssignments(
    assignments: ConversationPanelAssignments,
  ): Promise<void> {
    await this.ensureLoaded()

    const previous = this.views
    const next = Object.fromEntries(
      assignments.assignments
        .filter((assignment) => !this.closedTabs.has(assignment.tabId))
        .map((assignment) => [
          String(assignment.tabId),
          {
            ...assignment,
            autoOpenAttempted:
              previous[String(assignment.tabId)]?.autoOpenAttempted,
          },
        ]),
    )
    const nextGlow: ConversationGlowTabs = {}
    for (const working of assignments.workingTabs ?? []) {
      if (this.closedTabs.has(working.tabId)) continue
      nextGlow[String(working.tabId)] = {
        conversationId: working.conversationId,
        runId: working.runId,
      }
    }
    const previousGlow = this.glow
    const unlit = Object.entries(previousGlow)
      .filter(([tabId, lit]) => !sameRun(lit, nextGlow[tabId]))
      .map(([tabId, lit]) => ({ tabId: Number(tabId), ...lit }))
    const lit = Object.entries(nextGlow)
      .filter(([tabId, working]) => !sameRun(working, previousGlow[tabId]))
      .map(([tabId, working]) => ({ tabId: Number(tabId), ...working }))

    const interactive = this.isInteractive()
    const scanKey = interactive
      ? JSON.stringify({ assignments, views: next })
      : undefined
    const scanNeeded = interactive && this.interactiveScanKey !== scanKey
    const toOpen = interactive
      ? []
      : Object.values(next).filter(
          (assignment) =>
            assignment.status === 'running' &&
            assignment.autoOpenId &&
            assignment.autoOpenId !== assignment.autoOpenAttempted,
        )
    // Persist consumption BEFORE the native call. Replaying after an ambiguous
    // failure or worker restart could override a user's close. Heartbeats repair
    // routing only; a new turn keeps the same creation id and cannot reopen it.
    for (const assignment of toOpen)
      assignment.autoOpenAttempted = assignment.autoOpenId

    // Storage is the handoff to independently mounted React panels. Commit it
    // before opening anything, but do not advance memory if the write fails:
    // the next heartbeat must still see the old state and retry the full handoff.
    await this.deps.writeViews(next)
    this.views = next
    // Same rule for glow: record it before the messages go out, so a worker
    // restart mid-way still knows which tabs to switch off later.
    await this.deps.writeGlow?.(nextGlow)
    this.glow = nextGlow
    const running = assignments.runningConversations ?? []
    const runningKey = JSON.stringify(running)
    if (this.deps.writeRunning && runningKey !== this.writtenRunning) {
      await this.deps.writeRunning(running)
      this.writtenRunning = runningKey
    }
    this.running = running

    for (const stopped of unlit) {
      this.recentlyUnlit.delete(stopped.tabId)
      this.recentlyUnlit.set(stopped.tabId, stopped.conversationId)
    }
    for (const working of lit) this.recentlyUnlit.delete(working.tabId)
    for (const tabId of this.recentlyUnlit.keys()) {
      if (this.recentlyUnlit.size <= MAX_RECENTLY_UNLIT) break
      this.recentlyUnlit.delete(tabId)
    }

    if (scanNeeded) {
      await this.currentSelections()
      if (await this.rememberWorkedAndHomeChats(assignments, next))
        await this.deps.writeLocalState?.(this.localState)
    }

    await Promise.all(toOpen.map((assignment) => this.open(assignment)))
    await this.deactivate(unlit, next)
    for (const working of lit) await this.activate(working)
    if (scanNeeded) {
      await this.maybeOpenActiveTabs()
      this.interactiveScanKey = scanKey
    }
  }

  /**
   * The conversation whose run works in `tabId`, for the glow content script
   * to ask when its page starts. The push in `applyAssignments` reaches only
   * a page that is already there: a tab the agent opens is working before
   * its first page commits, and a page that keeps loading (PDF viewers, SSO
   * and streaming frames) never reaches the `complete` that `refreshGlow`
   * waits for, so without this pull such a tab never glows or gets its dot.
   */
  async workingConversation(tabId: number): Promise<string | undefined> {
    await this.reconciliation.catch(() => undefined)
    await this.ensureLoaded().catch(() => undefined)
    return this.glow[String(tabId)]?.conversationId
  }

  /**
   * Re-sends the glow state to a tab that just finished loading: on for a
   * tab still worked in, and off again for one recently switched off, whose
   * page may have missed that message while it was loading.
   */
  async refreshGlow(tabId: number): Promise<void> {
    await this.reconciliation.catch(() => undefined)
    await this.ensureLoaded().catch(() => undefined)
    const lit = this.glow[String(tabId)]
    const unlit = lit ? undefined : this.recentlyUnlit.get(tabId)
    if (!lit && !unlit) return
    try {
      await this.deps.sendGlow(tabId, {
        conversationId: lit?.conversationId ?? unlit ?? '',
        isActive: Boolean(lit),
      })
    } catch (error) {
      this.reportError(error, { phase: 'glow', tabId })
    }
  }

  private async deactivate(
    stopped: GlowingTab[],
    next: ConversationPanelViews,
  ): Promise<void> {
    // A run's outcome comes from the routing table: any panel still showing
    // that exact run says whether it completed (for the first-run confetti).
    const completedRuns = new Set(
      Object.values(next)
        .filter((assignment) => assignment.status === 'completed')
        .map((assignment) => runKey(assignment)),
    )
    const completed = stopped.filter((glow) => completedRuns.has(runKey(glow)))
    let showCompletion = false
    if (completed.length > 0) {
      try {
        showCompletion = !(await this.deps.hasShownConfetti())
      } catch (error) {
        this.reportError(error, { phase: 'completion-effect' })
      }
    }
    const confettiTabId = completed[0]?.tabId

    for (const assignment of stopped) {
      try {
        await this.deps.sendGlow(assignment.tabId, {
          conversationId: assignment.conversationId,
          isActive: false,
          ...(showCompletion && {
            showConfetti: assignment.tabId === confettiTabId,
          }),
        })
      } catch (error) {
        this.reportError(error, {
          phase: 'completion-effect',
          tabId: assignment.tabId,
        })
      }
    }
    if (showCompletion) {
      try {
        await this.deps.markConfettiShown()
      } catch (error) {
        this.reportError(error, { phase: 'completion-effect' })
      }
    }
  }

  private async runReconnectLoop(): Promise<void> {
    let retryDelayMs = 250
    while (!this.stopped) {
      this.connectAbort = new AbortController()
      try {
        await this.consumeAssignments(this.connectAbort.signal)
        retryDelayMs = 250
      } catch (error) {
        if (this.stopped || this.connectAbort.signal.aborted) break
        this.reportError(error, { phase: 'stream' })
      }
      if (this.stopped) break
      await (this.deps.wait ?? waitFor)(
        retryDelayMs,
        this.connectAbort.signal,
      ).catch(() => undefined)
      retryDelayMs = Math.min(retryDelayMs * 2, 5_000)
    }
  }

  private async consumeAssignments(signal: AbortSignal): Promise<void> {
    const serverUrl = await this.deps.resolveServerUrl()
    const connection = new AbortController()
    const forward = () => connection.abort(signal.reason)
    if (signal.aborted) forward()
    signal.addEventListener('abort', forward, { once: true })
    const guard = stallGuard(
      connection,
      this.deps.streamStallMs ?? DEFAULT_STREAM_STALL_MS,
    )
    try {
      const query = await this.identityQuery()
      const response = await this.deps.fetchStream(
        `${serverUrl}/chat/panels${query}`,
        {
          headers: { Accept: 'text/event-stream' },
          signal: connection.signal,
        },
      )
      if (!response.ok || !response.body) {
        throw new Error(`Conversation panels unavailable (${response.status})`)
      }

      // The parser buffers arbitrary fetch chunk boundaries. Each full
      // assignment set is reconciled in stream order, including periodic
      // healing heartbeats.
      const events = response.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(watchActivity<string>(() => guard.touch()))
        .pipeThrough(new EventSourceParserStream())
      let scheduleRevision: number | undefined
      let isFirst = true
      for await (const message of events) {
        let decoded: unknown
        try {
          decoded = JSON.parse(message.data)
        } catch {
          continue
        }
        const assignments =
          ConversationPanelAssignmentsSchema.safeParse(decoded)
        if (!assignments.success) continue
        const revision = assignments.data.scheduleRevision
        if (isFirst || revision !== scheduleRevision) {
          isFirst = false
          scheduleRevision = revision
          await this.deps
            .onScheduleChange?.()
            .catch((error) => this.reportError(error, { phase: 'stream' }))
        }
        await this.reconcile(assignments.data)
      }
    } finally {
      guard.stop()
      signal.removeEventListener('abort', forward)
    }
  }

  /** Empty when the worker cannot identify itself; panels work without it. */
  private async identityQuery(): Promise<string> {
    try {
      const worker = await this.deps.identify?.()
      if (!worker) return ''
      return `?${new URLSearchParams({
        profileId: worker.profileId,
        workerId: worker.workerId,
        ownSetup: String(worker.ownSetup),
      })}`
    } catch (error) {
      this.reportError(error, { phase: 'stream' })
      return ''
    }
  }

  private async open(assignment: ConversationPanelAssignment): Promise<void> {
    try {
      const browserTab = await this.deps.getTab(assignment.tabId)
      await this.deps.openPanel({
        tabId: assignment.tabId,
        windowId: browserTab.windowId,
      })
    } catch (error) {
      // The tab may have closed or native registration may have failed. Never
      // convert an uncertain result into a recurring instruction to reopen.
      this.reportError(error, {
        phase: 'open-panel',
        tabId: assignment.tabId,
      })
    }
  }

  private async activate(working: GlowingTab): Promise<void> {
    try {
      await this.deps.sendGlow(working.tabId, {
        conversationId: working.conversationId,
        isActive: true,
      })
    } catch (error) {
      this.reportError(error, { phase: 'glow', tabId: working.tabId })
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      const loading = Promise.all([
        this.deps.readViews(),
        this.deps.readGlow?.() ?? Promise.resolve(this.glow),
        this.deps.readSelections?.() ?? Promise.resolve(this.selections),
        this.deps.readLocalState?.() ?? Promise.resolve(this.localState),
      ]).then(([views, glow, selections, localState]) => {
        // Session storage carries the last assignment set across MV3 worker
        // suspension, allowing reconciliation to stop glows from a finished run.
        this.views = views
        this.glow = glow
        this.selections = selections
        this.localState = {
          closed: localState?.closed ?? {},
          worked: localState?.worked ?? {},
          open: localState?.open ?? {},
          homeChats: localState?.homeChats ?? {},
          pendingOpen: localState?.pendingOpen ?? {},
        }
      })
      this.loadPromise = loading
      try {
        await loading
      } catch (error) {
        // Storage can be briefly unavailable during extension startup. A failed
        // read must not poison every later SSE reconnect with the same promise.
        if (this.loadPromise === loading) this.loadPromise = undefined
        throw error
      }
      return
    }
    await this.loadPromise
  }

  private reportError(
    error: unknown,
    context: ConversationPanelBrokerErrorContext,
  ): void {
    try {
      this.deps.reportError?.(error, context)
    } catch {
      // Diagnostics must never become another failure in the reconciliation path.
    }
  }
}

interface GlowingTab {
  tabId: number
  conversationId: string
  runId: string
}

function sameRun(
  left: { conversationId: string; runId: string } | undefined,
  right: { conversationId: string; runId: string } | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.conversationId === right.conversationId &&
    left.runId === right.runId
  )
}

function runKey(run: { conversationId: string; runId: string }): string {
  return `${run.conversationId}\0${run.runId}`
}

function emptyLocalState(): ConversationPanelLocalState {
  return {
    closed: {},
    worked: {},
    open: {},
    homeChats: {},
    pendingOpen: {},
  }
}

function panelClosedKey(tabId: number, conversationId: string): string {
  return `${tabId}:${conversationId}`
}

export function isHomeChatUrl(url: string | undefined): boolean {
  if (!url) return false
  if (url.startsWith('chrome://newtab')) return true
  return /\/app\.html#\/home\/chat(?:[?/]|$)/.test(url)
}

function isExtensionAppUrl(url: string | undefined): boolean {
  if (!url) return false
  return /^chrome-extension:\/\/[^/]+\/app\.html(?:[?#]|$)/.test(url)
}

function conversationIdFromHomeUrl(
  url: string | undefined,
): string | undefined {
  if (!url) return undefined
  const query = url.split('?')[1]
  if (!query) return undefined
  const value = new URLSearchParams(query).get('conversationId')
  return value || undefined
}

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timeout = setTimeout(resolve, milliseconds)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
