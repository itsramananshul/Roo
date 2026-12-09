import type { PageSnapshot } from '@roo/shared/schemas/browser-context'
import { defineExtensionMessaging } from '@webext-core/messaging'

export const RuntimeMessageType = {
  getTabId: 'runtime.getTabId',
  stopAgent: 'runtime.stopAgent',
  getPageContext: 'runtime.getPageContext',
  getWorkingConversation: 'runtime.getWorkingConversation',
} as const

export interface RuntimeTabIdResponse {
  tabId?: number
}

/** Which conversation's run works in the asking tab, if any. */
export interface RuntimeWorkingConversationResponse {
  conversationId?: string
}

export interface RuntimeStopAgentData {
  conversationId: string
}

type RuntimeMessagesProtocol = {
  [RuntimeMessageType.getTabId](): RuntimeTabIdResponse
  [RuntimeMessageType.stopAgent](data: RuntimeStopAgentData): void
  [RuntimeMessageType.getPageContext](): PageSnapshot
  [RuntimeMessageType.getWorkingConversation](): RuntimeWorkingConversationResponse
}

const { sendMessage, onMessage } =
  defineExtensionMessaging<RuntimeMessagesProtocol>()

export { onMessage as onRuntimeMessage, sendMessage as sendRuntimeMessage }
