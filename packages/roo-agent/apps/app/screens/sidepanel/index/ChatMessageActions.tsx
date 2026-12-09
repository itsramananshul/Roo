import type { UIMessage } from 'ai'
import { CopyIcon } from 'lucide-react'
import type { FC } from 'react'
import { MessageAction, MessageActions } from '@/components/ai-elements/message'
import { SavePlaybookAction } from '@/screens/playbooks/SavePlaybookAction'
import { BranchFromHereButton } from './MessageBranchActions'
import { ReadAloudButton } from './ReadAloudButton'

export interface ChatMessageActionsProps {
  /** Enables "Branch from here" when the full message is available. */
  message?: UIMessage
  messageId: string
  messageText: string
}

export const ChatMessageActions: FC<ChatMessageActionsProps> = ({
  message,
  messageId,
  messageText,
}) => {
  return (
    <MessageActions>
      <MessageAction
        onClick={() => {
          navigator.clipboard.writeText(messageText)
        }}
        label="Copy"
        tooltip="Copy to clipboard"
      >
        <CopyIcon className="size-3" />
      </MessageAction>
      <SavePlaybookAction messageId={messageId} />
      <ReadAloudButton messageId={messageId} text={messageText} />
      {message && <BranchFromHereButton message={message} />}
    </MessageActions>
  )
}
