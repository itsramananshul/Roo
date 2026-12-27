import { Check, Clock, CornerDownLeft, Loader2 } from 'lucide-react'
import { type FC, useState } from 'react'
import { useQueueStyle } from '@/lib/theme/queue-style-storage'
import type { SteerChipView } from '@/modules/chat/steer-display'
import { SteerDraftInput } from './SteerDraftInput'
import {
  STEER_STATE_TEXT,
  type SteerQueueView,
  useSteerQueueView,
} from './steer-queue-view.hooks'

const TEXT_BUTTON =
  'cursor-pointer rounded-full px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground'

/**
 * Messages typed while Roo works, shown at the end of the chat: dashed while
 * they wait, solid once Roo has them.
 */
export const SteerQueueBubbles: FC = () => {
  const [style] = useQueueStyle()
  const view = useSteerQueueView()
  if (style !== 'bubbles' || view.steers.length === 0) return null

  return (
    <section
      className="flex flex-col items-end gap-3"
      aria-label="Messages for Roo"
    >
      {view.steers.map((steer) => (
        <SteerBubble key={steer.id} steer={steer} view={view} />
      ))}
    </section>
  )
}

const SteerBubble: FC<{ steer: SteerChipView; view: SteerQueueView }> = ({
  steer,
  view,
}) => {
  const [editing, setEditing] = useState(false)
  const delivered = steer.state === 'sent'

  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1">
      {delivered ? (
        <div className="wrap-anywhere whitespace-pre-wrap rounded-[18px] rounded-br-md bg-gradient-to-br from-[#3f48ee] to-[#3a7cf5] px-3.5 py-2 text-[13.5px] text-white leading-snug">
          {steer.text}
        </div>
      ) : editing ? (
        <SteerDraftInput
          initial={steer.text}
          className="flex w-64 items-center gap-1 rounded-[18px] rounded-br-md border-[#3466f6]/50 border-[1.5px] bg-background/80 py-1 pr-1 pl-3.5"
          onDone={(text) => {
            setEditing(false)
            if (text) view.save(steer, text)
          }}
        />
      ) : (
        <div className="wrap-anywhere whitespace-pre-wrap rounded-[18px] rounded-br-md border-[#3466f6]/45 border-[1.5px] border-dashed bg-[#3466f6]/10 px-3.5 py-2 text-[#1d3fae] text-[13.5px] leading-snug dark:border-[#7c9dff]/45 dark:bg-[#5078ff]/[0.12] dark:text-[#b9caff]">
          {steer.text}
        </div>
      )}
      <div className="flex items-center gap-1 text-[11px]">
        <span className="flex items-center gap-1 text-muted-foreground">
          {delivered ? (
            <Check className="size-3" />
          ) : steer.state === 'queued' ? (
            <Clock className="size-3" />
          ) : (
            <Loader2 className="size-3 animate-spin" />
          )}
          {STEER_STATE_TEXT[steer.state]}
        </span>
        {steer.editable && !editing && (
          <>
            <button
              type="button"
              onClick={() => view.sendNow(steer)}
              title="Interrupt Roo and send this now"
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#eef1ff] px-2 py-0.5 font-semibold text-[#3466f6] hover:bg-[#e2e8ff] dark:bg-[#5078ff]/[0.16] dark:text-[#9db5ff]"
            >
              <CornerDownLeft className="size-3" />
              Send now
            </button>
            <button
              type="button"
              onClick={() => setEditing(true)}
              className={TEXT_BUTTON}
            >
              Edit
            </button>
            <button
              type="button"
              onClick={() => view.remove(steer)}
              className={TEXT_BUTTON}
            >
              Remove
            </button>
          </>
        )}
      </div>
    </div>
  )
}
