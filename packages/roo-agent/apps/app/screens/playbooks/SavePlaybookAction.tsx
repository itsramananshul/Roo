import { BookmarkPlusIcon } from 'lucide-react'
import type { FC } from 'react'
import { toast } from 'sonner'
import { MessageAction } from '@/components/ai-elements/message'
import { useLatestChatSession } from '@/modules/chat/chat-session-context'
import { buildForkHint } from '@/modules/chat/conversation-branch'
import { useSavePlaybookFromConversation } from '@/modules/playbooks/playbooks.hooks'

/**
 * "Save as playbook" under an assistant message. The server records the
 * stored conversation up to this message into Markdown steps (credentials
 * redacted). During a live session the panel knows the message by a client
 * id the server never stored, so it also sends the role/text/position hint
 * the fork flow uses; the server refuses (404) rather than record the whole
 * conversation when neither resolves.
 */
export const SavePlaybookAction: FC<{ messageId: string }> = ({
  messageId,
}) => {
  const session = useLatestChatSession()
  const save = useSavePlaybookFromConversation()

  return (
    <MessageAction
      label="Save as playbook"
      tooltip="Save as playbook"
      disabled={save.isPending}
      onClick={() => {
        const { conversationId, messages } = session.current
        const message = messages.find((each) => each.id === messageId)
        const hint = message ? buildForkHint(messages, message) : undefined
        save.mutate(
          { conversationId, messageId, hint },
          {
            onSuccess: (playbook) =>
              toast.success('Saved as playbook', {
                description: `Run it any time with "Run playbook ${playbook.name}", or edit it under Settings > Playbooks.`,
              }),
            onError: (error) =>
              toast.error('Could not save playbook', {
                description: error.message,
              }),
          },
        )
      }}
    >
      <BookmarkPlusIcon className="size-3" />
    </MessageAction>
  )
}
