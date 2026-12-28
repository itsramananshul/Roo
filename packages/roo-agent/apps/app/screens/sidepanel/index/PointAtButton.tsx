import { Crosshair, Loader2 } from 'lucide-react'
import { type FC, useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import {
  insertPointedNote,
  pointedCropFile,
  pointedNote,
} from '@/modules/chat/point-at'
import { usePointAt } from '@/modules/chat/point-at.hooks'

/** The tab the panel is showing, when it is a web page the picker can run in. */
async function currentWebTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab?.id !== undefined && /^https?:/i.test(tab.url ?? '')
    ? tab
    : undefined
}

/**
 * The composer's "Point at it": puts the current tab into the element picker;
 * the element the user clicks (the page does not see the click) is added to
 * the message as a note naming it and a cropped screenshot. Clicking again,
 * or Esc on the page or in the panel, cancels.
 */
export const PointAtButton: FC<{
  input: string
  onInputChange: (value: string) => void
  onAddFiles: (files: File[]) => void
  disabled?: boolean
}> = ({ input, onInputChange, onAddFiles, disabled }) => {
  const { point, cancel, pointing } = usePointAt()
  // The pick can take a while; add the note to what is typed by then.
  const inputRef = useRef(input)
  inputRef.current = input

  // Escape in the panel cancels too, since the keyboard often stays here
  // right after pressing the button.
  useEffect(() => {
    if (!pointing) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      // This Escape has already closed a menu or a dialog.
      if (event.defaultPrevented) return
      event.preventDefault()
      void cancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pointing, cancel])

  const start = async () => {
    const tab = await currentWebTab()
    if (!tab?.id) {
      toast.error('Open a web page in this tab to point at something on it.')
      return
    }
    const result = await point(tab.id).catch((error: unknown) => ({
      status: 'error' as const,
      error: error instanceof Error ? error.message : String(error),
    }))
    if (result.status === 'error') {
      toast.error(`Could not point: ${result.error}`)
      return
    }
    if (result.status !== 'picked') return
    const file = pointedCropFile(result.element)
    if (file) onAddFiles([file])
    onInputChange(
      insertPointedNote(inputRef.current, pointedNote(result.element)),
    )
  }

  return (
    <button
      type="button"
      disabled={disabled && !pointing}
      onClick={() => (pointing ? void cancel() : void start())}
      title={
        pointing
          ? 'Click an element on the page (Esc cancels). Click here to stop.'
          : 'Point at it: click an element on the page to add it to your message'
      }
      aria-pressed={pointing}
      className={cn(
        'shrink-0 cursor-pointer rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40',
        pointing && 'bg-[var(--accent-orange)]/15 text-[var(--accent-orange)]',
      )}
    >
      {pointing ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <Crosshair className="h-4 w-4" />
      )}
      <span className="sr-only">
        {pointing ? 'Stop pointing' : 'Point at an element on the page'}
      </span>
    </button>
  )
}
