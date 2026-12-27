/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  conversationForTab,
  conversationPanelSelectionsStorage,
  conversationPanelViewsStorage,
} from '@/lib/browser/conversationPanelStorage'
import {
  readPanelDraft,
  removePanelDraft,
  type SavedPanelDraft,
  writePanelDraft,
} from '@/lib/browser/panelDraftStorage'
import { resolvePanelTabId } from '@/lib/browser/panelTab'
import { logError } from '@/lib/log-error'

/** The chat a panel shows, as far as its draft is concerned. */
export interface ShownChat {
  conversationId: string
  isRestoring: boolean
  hasMessages: boolean
}

/**
 * Keeps the unsent message of a side panel across a reload of its page. The
 * browser may close and open the panel by itself, for example when the agent
 * closes a tab in the background, and gives the page no warning.
 */
export class PanelDraftKeeper {
  private tabId: number | undefined
  private loading: Promise<void> | undefined
  private isLoaded = false
  /** The draft of the page before this one, until its chat is shown. */
  private saved: SavedPanelDraft | undefined
  /** The chat this page is about to show in place of the one it began with. */
  private opening: string | undefined
  private wasRestoring = false
  private isWriting = false
  private waiting: SavedPanelDraft | undefined

  /** `firstConversationId` is the empty chat every panel page begins with. */
  constructor(private readonly firstConversationId: string) {}

  load(): Promise<void> {
    this.loading ??= this.read()
      .catch((error) => logError(error, { operation: 'read-panel-draft' }))
      .then(() => {
        this.isLoaded = true
      })
    return this.loading
  }

  private async read(): Promise<void> {
    const tabId = await resolvePanelTabId()
    if (tabId === undefined) return
    this.tabId = tabId
    const [saved, views, selections] = await Promise.all([
      readPanelDraft(tabId),
      conversationPanelViewsStorage.getValue(),
      conversationPanelSelectionsStorage.getValue(),
    ])
    this.saved = saved ?? undefined
    this.opening =
      conversationForTab(views, tabId)?.conversationId ??
      selections[String(tabId)]
  }

  /** The draft of the page before this one if it belongs here, only once. */
  take(chat: ShownChat): SavedPanelDraft | undefined {
    if (!this.isLoaded || !this.saved) return undefined
    const { conversationId, isNew } = this.identify(chat)
    const saved = this.saved
    if (saved.conversationId !== conversationId && !(saved.isNew && isNew))
      return undefined
    this.saved = undefined
    return saved
  }

  /** Mirrors the composer. A cleared one is forgotten at once. */
  keep(chat: ShownChat, text: string, attachedTabIds: number[]): void {
    if (!this.isLoaded || this.tabId === undefined) return
    const shown = this.identify(chat)
    if (!text) {
      // An empty composer says nothing about a draft it has not been given.
      if (this.saved) return
      this.waiting = undefined
      void removePanelDraft(this.tabId).catch(this.report)
      return
    }
    // Its chat may still be opening. What is typed until then joins it, unless
    // it is known to be another chat.
    if (this.saved && chat.isRestoring && !this.opening) return
    this.saved = undefined
    this.waiting = { ...shown, text, attachedTabIds }
    // No delay, as the page can go without a word. While one write is on its
    // way only the newest text waits, so typing never queues up writes.
    if (!this.isWriting) this.flush()
  }

  /** Writes what still waits, for a page that is going away. */
  flush = (): void => {
    const draft = this.waiting
    if (!draft || this.tabId === undefined) return
    this.waiting = undefined
    this.isWriting = true
    void writePanelDraft(this.tabId, draft)
      .catch(this.report)
      .then(() => {
        this.isWriting = false
        this.flush()
      })
  }

  private identify(chat: ShownChat): {
    conversationId: string
    isNew: boolean
  } {
    // It moved on, or the chat it wanted to show could not be loaded.
    if (
      chat.hasMessages ||
      chat.conversationId !== this.firstConversationId ||
      (this.wasRestoring && !chat.isRestoring)
    )
      this.opening = undefined
    this.wasRestoring = chat.isRestoring
    if (this.opening) return { conversationId: this.opening, isNew: false }
    return {
      conversationId: chat.conversationId,
      isNew: !chat.hasMessages && !chat.isRestoring,
    }
  }

  private readonly report = (error: unknown): void =>
    logError(error, { operation: 'write-panel-draft' })
}
