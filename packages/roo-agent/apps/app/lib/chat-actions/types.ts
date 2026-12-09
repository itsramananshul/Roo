import type { LegacyChatMode } from '@/modules/chat/chat-types'

/**
 * Base interface for all chat actions
 * @public
 */
export interface BaseChatAction {
  id: string
  timestamp: number
}

/**
 * Action for AI operations on selected tabs
 * @public
 */
export interface AITabAction extends BaseChatAction {
  type: 'ai-tab'
  name: string
  description: string
  tabs: chrome.tabs.Tab[]
}

/**
 * Action for BrowserOS queries
 * @public
 */
export interface BrowserOSAction extends BaseChatAction {
  type: 'browseros'
  /** Written by older versions only; ignored. */
  mode?: LegacyChatMode
  message: string
  tabs?: chrome.tabs.Tab[]
}

/**
 * Union type of all chat actions
 * @public
 */
export type ChatAction = AITabAction | BrowserOSAction

/**
 * Storage format for search actions passed between newtab and sidepanel
 * @public
 */
export interface SearchActionData {
  query: string
  /** Written by older versions only; ignored. */
  mode?: LegacyChatMode
  action?: ChatAction
}

/**
 * Helper to create an AI tab action
 * @public
 */
export const createAITabAction = (params: {
  name: string
  description: string
  tabs: chrome.tabs.Tab[]
}): AITabAction => ({
  id: crypto.randomUUID(),
  type: 'ai-tab',
  timestamp: Date.now(),
  name: params.name,
  description: params.description,
  tabs: params.tabs,
})

/**
 * Helper to create a BrowserOS action
 * @public
 */
export const createBrowserOSAction = (params: {
  message: string
  tabs?: chrome.tabs.Tab[]
}): BrowserOSAction => ({
  id: crypto.randomUUID(),
  type: 'browseros',
  timestamp: Date.now(),
  message: params.message,
  tabs: params.tabs,
})
