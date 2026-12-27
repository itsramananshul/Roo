import type { UIMessage } from 'ai'
import { CopyIcon, GitBranch, Loader2, PencilLine } from 'lucide-react'
import { type FC, useState } from 'react'
import { MessageAction, MessageActions } from '@/components/ai-elements/message'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import {
  useChatIsWorking,
  useLatestChatSession,
} from '@/modules/chat/chat-session-context'
import { messageRawText } from '@/modules/chat/conversation-branch'

/**
 * "Branch from here": opens a new conversation holding everything up to and
 * including this message, in this tab. The current conversation is kept.
 */
export const BranchFromHereButton: FC<{ message: UIMessage }> = ({
  message,
}) => {
  const session = useLatestChatSession()
  const [pending, setPending] = useState(false)
  return (
    <MessageAction
      label="Branch from here"
      tooltip="Branch from here"
      disabled={pending}
      onClick={async () => {
        setPending(true)
        try {
          await session.current.branchFromMessage(message)
        } finally {
          setPending(false)
        }
      }}
    >
      {pending ? (
        <Loader2 className="size-3 animate-spin" />
      ) : (
        <GitBranch className="size-3" />
      )}
    </MessageAction>
  )
}

/**
 * Actions on the user's own messages. Editing never rewrites history: it
 * branches just before the message and sends the edited text in the branch.
 */
export const UserMessageActions: FC<{ message: UIMessage }> = ({ message }) => {
  const session = useLatestChatSession()
  const isBusy = useChatIsWorking()
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // As written: the draft and the copy keep newlines and code blocks.
  const original = messageRawText(message)

  const submit = async () => {
    if (draft === null || !draft.trim()) return
    setSaving(true)
    try {
      if (await session.current.editAndResend(message, draft)) setDraft(null)
    } finally {
      setSaving(false)
    }
  }

  return (
    <MessageActions className="ml-auto opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
      <MessageAction
        label="Copy"
        tooltip="Copy"
        onClick={() => void navigator.clipboard.writeText(original)}
      >
        <CopyIcon className="size-3" />
      </MessageAction>
      <MessageAction
        label="Edit and resend"
        tooltip={
          isBusy
            ? 'Edit and resend in a new branch (the current run keeps going)'
            : 'Edit and resend in a new branch'
        }
        onClick={() => setDraft(original)}
      >
        <PencilLine className="size-3" />
      </MessageAction>
      <BranchFromHereButton message={message} />

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(null)
        }}
      >
        <DialogContent
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) {
              event.preventDefault()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>Edit and resend</DialogTitle>
            <DialogDescription>
              Sends the edited message in a new branch. This conversation stays
              as it is.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={draft ?? ''}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void submit()
              }
            }}
            className="max-h-64 min-h-24"
            aria-label="Edited message"
          />
          <DialogFooter>
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
            <Button disabled={saving || !draft?.trim()} onClick={submit}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Send in new branch
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </MessageActions>
  )
}
