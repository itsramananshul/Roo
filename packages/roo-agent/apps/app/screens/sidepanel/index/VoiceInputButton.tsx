import { Loader2, Mic, Square } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import type { Dictations } from '@/lib/voice/dictations'
import { shortcutLabel } from '@/lib/voice/shortcut'
import { formatElapsed, insertTranscript } from '@/lib/voice/transcript'
import { usePushToTalk } from '@/lib/voice/usePushToTalk'

/**
 * The composer's mic: click to toggle dictation, or hold to talk and release to
 * insert. The hold-to-talk keyboard shortcut (Settings → Voice) drives
 * the same control, from the panel or from the page the panel belongs to.
 *
 * Engines, permissions and the hotkey relay live in lib/voice; this component
 * only turns gestures into events and transcripts into composer text.
 */
export const VoiceInputButton: FC<{
  input: string
  onInputChange: (value: string) => void
  /** The chat this composer writes to, or null while one is being opened. */
  chatId: string | null
  dictations?: Dictations
  disabled?: boolean
  /** The settings page reuses the button to try voice input out. */
  listenToPageHotkey?: boolean
  hotkeyEnabled?: boolean
}> = ({
  input,
  onInputChange,
  chatId,
  dictations,
  disabled,
  listenToPageHotkey = true,
  hotkeyEnabled = true,
}) => {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef(input)
  inputRef.current = input
  /** Composer text that, once rendered, should be sent (auto-send). */
  const pendingSendRef = useRef<string | null>(null)
  const caretRef = useRef<number | null>(null)
  const chatIdRef = useRef(chatId)
  chatIdRef.current = chatId

  const voice = usePushToTalk({
    listenToPageHotkey,
    hotkeyEnabled,
    chatId,
    dictations,
    onTranscript: (text, { hold, spokenIn }) => {
      const textarea = buttonRef.current?.form?.querySelector('textarea')
      const focused = Boolean(textarea && document.activeElement === textarea)
      const next = insertTranscript(
        inputRef.current,
        text,
        focused && textarea
          ? { start: textarea.selectionStart, end: textarea.selectionEnd }
          : null,
      )
      inputRef.current = next.value
      caretRef.current = focused ? next.caret : null
      // Another chat may have been opened since: words are only sent by
      // themselves where they were spoken, and wait in the composer elsewhere.
      const stillOpen = spokenIn !== null && spokenIn === chatIdRef.current
      if (hold && voice.settings.autoSend && stillOpen) {
        pendingSendRef.current = next.value
      }
      onInputChange(next.value)
    },
  })

  // Runs after the composer re-renders with the transcript, so the submit
  // handler and caret see the new text.
  useEffect(() => {
    const textarea = buttonRef.current?.form?.querySelector('textarea')
    if (caretRef.current !== null && textarea) {
      textarea.setSelectionRange(caretRef.current, caretRef.current)
      caretRef.current = null
    }
    if (pendingSendRef.current !== null && pendingSendRef.current === input) {
      pendingSendRef.current = null
      buttonRef.current?.form?.requestSubmit()
    }
  }, [input])

  const live = voice.phase !== null
  const elapsed = useElapsed(voice.startedAt)
  const isMac = navigator.platform.toUpperCase().includes('MAC')
  const hotkey = voice.settings.shortcutEnabled
    ? shortcutLabel(voice.settings.shortcut, isMac)
    : null

  const status = (() => {
    switch (voice.phase) {
      case 'starting':
        return 'Starting microphone…'
      case 'downloading-model':
        return 'Downloading speech model… (one time)'
      case 'listening':
        if (voice.interim) return voice.interim
        if (voice.mode === 'toggle') return 'Listening… click the mic to stop'
        if (voice.mode === 'hotkey' && hotkey) {
          return `Listening… release ${hotkey} to stop`
        }
        return 'Listening… release to stop'
      case 'transcribing':
        return 'Transcribing…'
      default:
        return voice.transcribing ? 'Transcribing…' : null
    }
  })()

  const title = hotkey
    ? `Click to dictate, or hold to talk (or hold ${hotkey})`
    : 'Click to dictate, or hold to talk'

  return (
    <>
      {status && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute right-0 bottom-full left-0 mb-2 flex items-center gap-2 rounded-xl border border-border/60 bg-background/95 px-3 py-2 text-xs shadow-sm backdrop-blur"
        >
          {voice.phase === 'listening' ? (
            <>
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500/70" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
              </span>
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                {formatElapsed(elapsed)}
              </span>
            </>
          ) : (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
          )}
          <span
            className={cn(
              'line-clamp-3 min-w-0',
              voice.interim && voice.phase === 'listening'
                ? 'text-foreground'
                : 'text-muted-foreground',
            )}
          >
            {status}
          </span>
        </div>
      )}
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled && !live}
        // Keep focus (and the caret) in the composer while pressing the mic.
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          voice.pointerDown()
        }}
        onPointerUp={() => voice.pointerUp()}
        onPointerCancel={() => voice.blur()}
        onClick={(event) => {
          // Keyboard activation (Enter/Space) has no pointer events: treat it
          // as a click, which toggles.
          if (event.detail === 0) {
            voice.pointerDown()
            voice.pointerUp()
          }
        }}
        aria-pressed={live}
        title={title}
        className={cn(
          'shrink-0 cursor-pointer touch-none select-none rounded-full p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40',
          live &&
            'animate-pulse bg-[var(--accent-orange)]/15 text-[var(--accent-orange)]',
        )}
      >
        {live && voice.mode === 'toggle' ? (
          <Square className="h-4 w-4" />
        ) : voice.transcribing && !live ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Mic className="h-4 w-4" />
        )}
        <span className="sr-only">{live ? 'Stop dictation' : title}</span>
      </button>
    </>
  )
}

/** Milliseconds since `since`, re-rendering a few times a second. */
function useElapsed(since: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [since])
  return since === null ? 0 : now - since
}
