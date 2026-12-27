import { Check, Clock, CornerDownLeft, Loader2, Pencil, X } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { useQueueStyle } from '@/lib/theme/queue-style-storage'
import { cn } from '@/lib/utils'
import type { SteerChipView } from '@/modules/chat/steer-display'
import { SteerDraftInput } from './SteerDraftInput'
import {
  STEER_STATE_TEXT,
  type SteerQueueView,
  useSteerQueueView,
} from './steer-queue-view.hooks'

const ICON_BUTTON =
  'grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground'

/** "Up next": messages typed while Roo works, listed above the message box. */
export const SteerQueueCard: FC = () => {
  const [style] = useQueueStyle()
  const view = useSteerQueueView()
  if (style !== 'card' || view.steers.length === 0) return null

  const waiting = view.steers.filter((steer) => steer.state !== 'sent').length

  return (
    <section
      className="roo-glass mx-3 mb-1.5 rounded-2xl px-1.5 pt-2 pb-1.5"
      aria-label="Up next for Roo"
    >
      <div className="flex items-center gap-1.5 px-2 pb-1.5 font-semibold text-[11.5px]">
        <Clock className="size-3" />
        Up next for Roo
        {waiting > 0 && (
          <span className="ml-auto font-normal text-muted-foreground">
            {waiting} waiting
          </span>
        )}
      </div>
      <ol>
        {view.steers.map((steer, index) => (
          <SteerQueueRow
            key={steer.id}
            steer={steer}
            index={index}
            view={view}
          />
        ))}
      </ol>
    </section>
  )
}

const SteerQueueRow: FC<{
  steer: SteerChipView
  index: number
  view: SteerQueueView
}> = ({ steer, index, view }) => {
  const [editing, setEditing] = useState(false)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)

  useEffect(() => {
    if (editing) {
      wasEditing.current = true
      return
    }
    if (wasEditing.current) {
      wasEditing.current = false
      editButtonRef.current?.focus()
    }
  }, [editing])

  return (
    <li
      className={cn(
        'flex min-h-9 items-center gap-2 rounded-[10px] px-2 py-1 text-[12.5px]',
        index > 0 && 'border-border/50 border-t',
        !steer.editable && 'text-muted-foreground',
      )}
      title={`${STEER_STATE_TEXT[steer.state]}: ${steer.text}`}
    >
      <span className="grid size-[18px] shrink-0 place-items-center rounded-full bg-[#eef1ff] font-bold text-[#3466f6] text-[10px] dark:bg-[#5078ff]/[0.16] dark:text-[#9db5ff]">
        {steer.state === 'sent' ? (
          <Check className="size-3" />
        ) : steer.state === 'queued' ? (
          index + 1
        ) : (
          <Loader2 className="size-3 animate-spin" />
        )}
      </span>
      {editing ? (
        <SteerDraftInput
          initial={steer.text}
          className="flex min-w-0 flex-1 items-center gap-1"
          onDone={(text) => {
            setEditing(false)
            if (text) view.save(steer, text)
          }}
        />
      ) : (
        <span className="min-w-0 flex-1 truncate">{steer.text}</span>
      )}
      {steer.editable && !editing && (
        <>
          <button
            type="button"
            onClick={() => view.sendNow(steer)}
            title="Interrupt Roo and send this now"
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-gradient-to-br from-[#3f48ee] to-[#38b4fb] px-2.5 font-semibold text-[11px] text-white transition-opacity hover:opacity-90"
          >
            <CornerDownLeft className="size-3" />
            Now
          </button>
          <button
            ref={editButtonRef}
            type="button"
            onClick={() => setEditing(true)}
            title="Edit before Roo reads it"
            className={ICON_BUTTON}
          >
            <Pencil className="size-3.5" />
            <span className="sr-only">Edit queued message</span>
          </button>
          <button
            type="button"
            onClick={() => view.remove(steer)}
            title="Remove this message"
            className={ICON_BUTTON}
          >
            <X className="size-3.5" />
            <span className="sr-only">Remove queued message</span>
          </button>
        </>
      )}
      {steer.state === 'sent' && (
        <span className="shrink-0 text-[11px]">Roo has it</span>
      )}
    </li>
  )
}
