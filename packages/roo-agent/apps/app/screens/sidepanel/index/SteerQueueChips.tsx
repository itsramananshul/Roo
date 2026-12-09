import { Check, Clock, Loader2, Pencil, X, Zap } from 'lucide-react'
import { type FC, useState } from 'react'
import { toast } from 'sonner'
import { logError } from '@/lib/log-error'
import { cn } from '@/lib/utils'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import {
  type SteerChipView,
  steerChipViews,
} from '@/modules/chat/steer-display'
import {
  SteerConflictError,
  useSteerQueue,
  useSteerQueueMutations,
} from '@/modules/chat/steer-queue.hooks'

/**
 * Messages typed while the agent works. A chip can be edited, withdrawn, or
 * sent right away ("steer now", which interrupts the current turn) while it
 * waits in the server queue; once the agent has it, the server refuses (409)
 * and the chip shows it as sent. When the run ends, the server's transcript
 * shows each message where the agent received it.
 */
export const SteerQueueChips: FC = () => {
  const { conversationId, status, reviseSteerMessage, pendingSteers } =
    useChatSessionContext()
  const isRunning = status === 'streaming' || status === 'submitted'
  const { data: queued = [] } = useSteerQueue(conversationId, isRunning)
  const { edit, cancel, steerNow } = useSteerQueueMutations(conversationId)
  const steers = steerChipViews(pendingSteers, queued)

  if (!isRunning || steers.length === 0) return null

  const reportFailure = (error: unknown) => {
    if (error instanceof SteerConflictError) {
      toast.info(error.message)
      return
    }
    toast.error('Couldn’t update the queued message.')
    logError(error, { operation: 'steer-queue' })
  }

  return (
    <section
      className="mx-3 mb-1 flex flex-col gap-1"
      aria-label="Queued messages"
    >
      <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
        <Clock className="h-3 w-3" />
        Sent to the agent while it works
      </span>
      <div className="flex flex-wrap gap-1.5">
        {steers.map((steer) => (
          <SteerChip
            key={steer.id}
            steer={steer}
            onSave={(text) =>
              edit.mutate(
                { steerId: steer.id, text },
                {
                  onSuccess: (saved) =>
                    reviseSteerMessage(saved.id, saved.text),
                  onError: reportFailure,
                },
              )
            }
            onCancel={() =>
              cancel.mutate(
                { steerId: steer.id },
                {
                  onSuccess: () => reviseSteerMessage(steer.id, null),
                  onError: reportFailure,
                },
              )
            }
            onSteerNow={() =>
              steerNow.mutate({ steerId: steer.id }, { onError: reportFailure })
            }
          />
        ))}
      </div>
    </section>
  )
}

const CHIP_TITLE: Record<SteerChipView['state'], string> = {
  sending: 'Sending to the agent',
  queued: 'Queued for the agent’s next step',
  delivering: 'Being delivered to the agent',
  sent: 'The agent has this message',
}

const SteerChip: FC<{
  steer: SteerChipView
  onSave: (text: string) => void
  onCancel: () => void
  onSteerNow: () => void
}> = ({ steer, onSave, onCancel, onSteerNow }) => {
  const [draft, setDraft] = useState<string | null>(null)
  const locked = !steer.editable

  if (draft !== null) {
    const submit = () => {
      const text = draft.trim()
      setDraft(null)
      if (text && text !== steer.text) onSave(text)
    }
    return (
      <form
        className="flex w-full items-center gap-1 rounded-full border border-[var(--accent-orange)]/40 bg-background py-0.5 pr-1 pl-2.5"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <input
          // biome-ignore lint/a11y/noAutofocus: the user just asked to edit this chip
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setDraft(null)
          }}
          aria-label="Edit queued message"
          className="min-w-0 flex-1 bg-transparent text-[11px] outline-none"
        />
        <button
          type="submit"
          title="Save"
          className="cursor-pointer rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Check className="h-3 w-3" />
          <span className="sr-only">Save</span>
        </button>
      </form>
    )
  }

  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/60 py-0.5 pr-1 pl-2.5 text-[11px]',
        locked && 'opacity-70',
      )}
      title={`${CHIP_TITLE[steer.state]}: ${steer.text}`}
    >
      {(steer.state === 'sending' || steer.state === 'delivering') && (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
      )}
      {steer.state === 'sent' && <Check className="h-3 w-3 shrink-0" />}
      <span className="truncate">{steer.text}</span>
      {!locked && (
        <>
          <button
            type="button"
            onClick={onSteerNow}
            title="Interrupt and send now"
            className="cursor-pointer rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <Zap className="h-3 w-3" />
            <span className="sr-only">Steer now</span>
          </button>
          <button
            type="button"
            onClick={() => setDraft(steer.text)}
            title="Edit before the agent reads it"
            className="cursor-pointer rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <Pencil className="h-3 w-3" />
            <span className="sr-only">Edit queued message</span>
          </button>
          <button
            type="button"
            onClick={onCancel}
            title="Cancel this message"
            className="cursor-pointer rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <X className="h-3 w-3" />
            <span className="sr-only">Cancel queued message</span>
          </button>
        </>
      )}
    </span>
  )
}
