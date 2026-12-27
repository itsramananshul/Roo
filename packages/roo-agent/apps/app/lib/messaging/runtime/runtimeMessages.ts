import type { PageSnapshot } from '@roo/shared/schemas/browser-context'
import { defineExtensionMessaging } from '@webext-core/messaging'
import type { SelectedTextData } from '@/lib/selected-text/selectedTextStorage'

export const RuntimeMessageType = {
  selectedText: 'runtime.selectedText',
  stopAgent: 'runtime.stopAgent',
  getPageContext: 'runtime.getPageContext',
  getWorkingConversation: 'runtime.getWorkingConversation',
  leaveHomeChat: 'runtime.leaveHomeChat',
  leavePanelChat: 'runtime.leavePanelChat',
} as const

/** What is marked on the sending page now, or null when nothing is. */
export type RuntimeSelectedTextData = Pick<
  SelectedTextData,
  'text' | 'pageUrl' | 'pageTitle' | 'truncated' | 'totalLength'
> | null

/** Which conversation's run works in the asking tab, if any. */
export interface RuntimeWorkingConversationResponse {
  conversationId?: string
}

export interface RuntimeStopAgentData {
  conversationId: string
}

/** The chat the sending home page no longer shows. */
export interface RuntimeLeaveHomeChatData {
  conversationId: string
}

/** The chat the side panel of this tab left without opening another one. */
export interface RuntimeLeavePanelChatData {
  tabId: number
  conversationId: string
}

type RuntimeMessagesProtocol = {
  [RuntimeMessageType.selectedText](data: RuntimeSelectedTextData): void
  [RuntimeMessageType.stopAgent](data: RuntimeStopAgentData): void
  [RuntimeMessageType.getPageContext](): PageSnapshot
  [RuntimeMessageType.getWorkingConversation](): RuntimeWorkingConversationResponse
  [RuntimeMessageType.leaveHomeChat](data: RuntimeLeaveHomeChatData): void
  [RuntimeMessageType.leavePanelChat](data: RuntimeLeavePanelChatData): void
}

const { sendMessage, onMessage } =
  defineExtensionMessaging<RuntimeMessagesProtocol>()

export { onMessage as onRuntimeMessage, sendMessage as sendRuntimeMessage }
