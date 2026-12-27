import { Keyboard } from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import {
  ShortcutCapture,
  tokenLabel,
  type VoiceShortcut,
} from '@/lib/voice/shortcut'

/** Shows a combo as key caps. */
export const ShortcutKeys: FC<{ keys: string[]; isMac: boolean }> = ({
  keys,
  isMac,
}) => (
  <KbdGroup>
    {keys.map((token) => (
      <Kbd key={token}>{tokenLabel(token, isMac)}</Kbd>
    ))}
  </KbdGroup>
)

/**
 * "Press the keys, it captures them": while recording, every key event on the
 * page is swallowed and the largest set held at once becomes the combo when
 * all are released. Escape cancels.
 */
export const ShortcutRecorder: FC<{
  isMac: boolean
  /** Owned by the page so other key listeners can stand down meanwhile. */
  recording: boolean
  setRecording: (recording: boolean) => void
  onRecorded: (shortcut: VoiceShortcut) => void
}> = ({ isMac, recording, setRecording, onRecorded }) => {
  const [held, setHeld] = useState<string[]>([])
  const recordButtonRef = useRef<HTMLButtonElement>(null)
  const wasRecording = useRef(false)
  const callbacks = useRef({ setRecording, onRecorded })
  callbacks.current = { setRecording, onRecorded }

  useEffect(() => {
    if (recording) {
      wasRecording.current = true
      return
    }
    if (wasRecording.current) {
      wasRecording.current = false
      recordButtonRef.current?.focus()
    }
  }, [recording])

  useEffect(() => {
    if (!recording) return
    const capture = new ShortcutCapture(isMac)
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (capture.keyDown(event)) {
        callbacks.current.setRecording(false)
        return
      }
      setHeld(capture.current)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const result = capture.keyUp(event)
      setHeld(capture.current)
      if (result) {
        callbacks.current.setRecording(false)
        callbacks.current.onRecorded(result)
      }
    }
    const onBlur = () => callbacks.current.setRecording(false)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
      setHeld([])
    }
  }, [recording, isMac])

  if (!recording) {
    return (
      <Button
        ref={recordButtonRef}
        variant="outline"
        size="sm"
        onClick={() => setRecording(true)}
      >
        <Keyboard className="size-4" />
        Record shortcut
      </Button>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-[var(--accent-orange)] border-dashed px-3 py-2 text-sm">
      {held.length > 0 ? (
        <ShortcutKeys keys={held} isMac={isMac} />
      ) : (
        <span className="text-muted-foreground">
          Press and hold the keys you want, then let go. Esc cancels.
        </span>
      )}
      <Button variant="ghost" size="sm" onClick={() => setRecording(false)}>
        Cancel
      </Button>
    </div>
  )
}
