import { describe, expect, it, mock } from 'bun:test'
import type { UIMessage } from 'ai'
import { createElement, type FC, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  type ChatAction,
  createAITabAction,
  createRooAction,
} from '@/lib/chat-actions/types'

const box: FC<{ children?: ReactNode }> = ({ children }) =>
  createElement('div', null, children)
const nothing = () => null

mock.module('@/assets/roo_panda_face.png', () => ({ default: '' }))
mock.module('@/components/ai-elements/conversation', () => ({
  Conversation: box,
  ConversationContent: box,
  ConversationScrollButton: nothing,
}))
mock.module('@/components/ai-elements/message', () => ({
  Message: box,
  MessageContent: box,
  MessageResponse: box,
}))
mock.module('@/components/ai-elements/reasoning', () => ({
  Reasoning: box,
  ReasoningContent: box,
  ReasoningTrigger: box,
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({ conversationId: 'c1' }),
}))
mock.module('@/modules/chat/message-focus.hooks', () => ({
  useMessageFocus: () => undefined,
}))
mock.module('./BranchedFromLink', () => ({ BranchedFromLink: nothing }))
mock.module('./ChatMessageActions', () => ({ ChatMessageActions: nothing }))
mock.module('./ConnectAppCard', () => ({ ConnectAppCard: nothing }))
mock.module('./JtbdPopup', () => ({ JtbdPopup: nothing }))
mock.module('./MessageBranchActions', () => ({
  UserMessageActions: () => createElement('i', null, 'edit and resend'),
}))
mock.module('./MessagePreviews', () => ({
  LOCAL_FILE_MARKDOWN_COMPONENTS: {},
  MessagePreviews: nothing,
}))
mock.module('./ScheduleSuggestionCard', () => ({
  ScheduleSuggestionCard: nothing,
}))
mock.module('./SteerQueueBubbles', () => ({ SteerQueueBubbles: nothing }))
mock.module('./ToolBatch', () => ({ ToolBatch: nothing }))

const { ChatMessages } = await import('./ChatMessages')

function render(action?: ChatAction, metadata?: unknown) {
  const message: UIMessage = {
    id: 'u1',
    role: 'user',
    metadata,
    parts: [{ type: 'text', text: 'Summarize this page' }],
  }
  return renderToStaticMarkup(
    createElement(ChatMessages, {
      messages: [message],
      status: 'ready',
      getActionForMessage: () => action,
      showJtbdPopup: false,
      showDontShowAgain: false,
      onTakeSurvey: () => {},
      onDismissJtbdPopup: () => {},
    }),
  )
}

describe('ChatMessages', () => {
  it('offers edit and branch on the message the user typed', () => {
    expect(render()).toContain('edit and resend')
  })

  it('offers them when a page was attached to the message too', () => {
    const html = render(
      createRooAction({ message: 'Summarize this page', tabs: [] }),
    )
    expect(html).toContain('Summarize this page')
    expect(html).toContain('edit and resend')
  })

  it('leaves them out of a ready-made tab action', () => {
    const html = render(
      createAITabAction({ name: 'Group tabs', description: '', tabs: [] }),
    )
    expect(html).toContain('Group tabs')
    expect(html).not.toContain('edit and resend')
  })

  it('blames the model provider only for what it cut off itself', () => {
    const note = { turnContinued: true }
    expect(render(undefined, note)).toContain('temporary model provider error')
    const again = render(undefined, { ...note, triedAgain: true })
    expect(again).toContain('Continued from where it stopped.')
    expect(again).not.toContain('error')
  })
})
