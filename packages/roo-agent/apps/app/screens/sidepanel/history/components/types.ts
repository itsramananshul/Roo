export interface HistoryConversation {
  id: string
  lastMessagedAt: number
  lastUserMessage: string
  /**
   * Provider or agent (and model, when pinned) the conversation runs on. Absent
   * for conversations that have not recorded a target yet.
   */
  pinnedLabel?: string
  /** A turn is in flight for this conversation, wherever it was started. */
  isRunning?: boolean
}

export type TimeGroup = 'today' | 'thisWeek' | 'thisMonth' | 'older'

export interface GroupedConversations {
  today: HistoryConversation[]
  thisWeek: HistoryConversation[]
  thisMonth: HistoryConversation[]
  older: HistoryConversation[]
}
