import { Check } from 'lucide-react'
import { type FC, useState } from 'react'

/** Inline editor for a waiting message. Enter saves, Shift+Enter adds a line, Escape cancels. */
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
      <textarea
        // biome-ignore lint/a11y/noAutofocus: the user just asked to edit this message
        autoFocus
        rows={1}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault()
            submit()
            return
          }
          // Escape during IME composition only cancels the composition.
          if (event.key === 'Escape' && !event.nativeEvent.isComposing)
            onDone(null)
        }}
        aria-label="Edit queued message"
        className="field-sizing-content max-h-40 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-[12.5px] outline-none"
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
