import { Check } from 'lucide-react'
import { type FC, useState } from 'react'

/** Inline editor for a waiting message. Enter saves, Escape cancels. */
export const SteerDraftInput: FC<{
  initial: string
  onDone: (text: string | null) => void
  className?: string
}> = ({ initial, onDone, className }) => {
  const [draft, setDraft] = useState(initial)
  const submit = () => {
    const text = draft.trim()
    onDone(text && text !== initial ? text : null)
  }
  return (
    <form
      className={className}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the user just asked to edit this message
        autoFocus
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          // Escape during IME composition only cancels the composition.
          if (event.key === 'Escape' && !event.nativeEvent.isComposing)
            onDone(null)
        }}
        aria-label="Edit queued message"
        className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
      />
      <button
        type="submit"
        title="Save"
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
      >
        <Check className="size-3.5" />
        <span className="sr-only">Save</span>
      </button>
    </form>
  )
}
