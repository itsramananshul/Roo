import { FileText, Pencil, Search, ShoppingCart, Sparkles } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import PandaFace from '@/assets/roo_panda_face.png'
import { logError } from '@/lib/log-error'
import { cn } from '@/lib/utils'
import {
  STARTER_PROMPT_SLOTS,
  type StarterPrompt,
} from '@/modules/chat/starter-prompts'
import { useStarterPrompts } from '@/modules/chat/starter-prompts.hooks'
import { saveStarterPrompts } from '@/modules/chat/starter-prompts-storage'
import { StarterPromptEditor } from './StarterPromptEditor'

const CHIP_COLORS = ['#3466f6', '#0ea5e9', '#f97316', '#8b5cf6']

/** An icon that fits the prompt's words; prompts are user-editable. */
function promptIcon(text: string) {
  const lower = text.toLowerCase()
  if (/summar|tl;?dr|key points/.test(lower)) return FileText
  if (/order|buy|shop|cart|amazon|purchase/.test(lower)) return ShoppingCart
  if (/research|search|find|look up|compare/.test(lower)) return Search
  return Sparkles
}

export interface ChatEmptyStateProps {
  mounted: boolean
  onSuggestionClick: (suggestion: string) => void
}

/** Shared by side-panel and new-tab chat. */
export const ChatEmptyState: FC<ChatEmptyStateProps> = ({
  mounted,
  onSuggestionClick,
}) => {
  const { prompts, isLoading, loadError, retry } = useStarterPrompts()
  const [editing, setEditing] = useState(false)
  const customizeRef = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)

  useEffect(() => {
    if (!editing && restoreFocus.current) {
      customizeRef.current?.focus()
      restoreFocus.current = false
    }
  }, [editing])

  const finishEditing = () => {
    restoreFocus.current = true
    setEditing(false)
  }

  const save = async (draft: StarterPrompt[]) => {
    try {
      await saveStarterPrompts(draft)
      finishEditing()
    } catch (error) {
      logError(error, { message: 'Failed to save starter prompts' })
      throw error
    }
  }

  // Grow with the editor in short panels; shrinking this centered flex child
  // would place the form's top above the parent's reachable scroll area.
  return (
    <div
      className={cn(
        'm-0! flex min-h-full w-full shrink-0 flex-col items-center justify-center gap-4 py-4 text-center opacity-0 transition-all duration-700',
        mounted ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0',
      )}
    >
      {editing ? (
        <StarterPromptEditor
          prompts={prompts}
          onSave={save}
          onCancel={finishEditing}
        />
      ) : (
        <>
          <img
            src={PandaFace}
            alt=""
            className="size-16 object-contain drop-shadow-[0_8px_20px_rgba(52,102,246,0.25)] dark:drop-shadow-none"
          />
          <div>
            <h2 className="mb-1.5 font-bold text-2xl tracking-[-0.025em]">
              What should <span className="roo-gradient-text">Roo</span> do?
            </h2>
            <p className="text-[13px] text-muted-foreground">
              Ask about this page, or tell Roo what to do
            </p>
          </div>
          <div className="mt-2 flex w-full max-w-[380px] flex-wrap justify-center gap-2">
            {STARTER_PROMPT_SLOTS.map((slot, index) => {
              const Icon = promptIcon(prompts[slot].display)
              return (
                <button
                  type="button"
                  key={slot}
                  onClick={() => onSuggestionClick(prompts[slot].prompt)}
                  title={prompts[slot].display}
                  className="roo-glass inline-flex h-9 max-w-full cursor-pointer items-center gap-2 rounded-full pr-3.5 pl-2 text-[13px] shadow-none transition-colors hover:border-[var(--accent-orange)]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    aria-hidden="true"
                    className="grid size-[22px] shrink-0 place-items-center rounded-[7px] text-white"
                    style={{
                      background: CHIP_COLORS[index % CHIP_COLORS.length],
                    }}
                  >
                    <Icon className="size-3" />
                  </span>
                  <span className="truncate">{prompts[slot].display}</span>
                </button>
              )
            })}
            <button
              ref={customizeRef}
              type="button"
              disabled={isLoading || loadError}
              onClick={() => setEditing(true)}
              className="roo-glass inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-[13px] text-muted-foreground shadow-none transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait"
            >
              <Pencil aria-hidden="true" className="size-3.5" />
              Edit
            </button>
            {loadError && (
              <p role="alert" className="basis-full text-destructive text-xs">
                Could not load saved prompts.{' '}
                <button type="button" onClick={retry} className="underline">
                  Retry
                </button>
              </p>
            )}
          </div>
        </>
      )}
    </div>
  )
}
