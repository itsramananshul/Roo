import { isComboCode, type VoiceShortcut } from './shortcut'

/**
 * When each key was last let go in this document. Watched from the moment the
 * script loads: a panel opened by a key press takes focus long before its
 * push-to-talk control is on the screen, and must know if the key went up in
 * between.
 */
const releases = new Map<string, number>()
if (typeof window !== 'undefined') {
  window.addEventListener(
    'keyup',
    (event) => releases.set(event.code, Date.now()),
    true,
  )
}

/** Whether a key of the combo was let go here since `time`. */
export function releasedAfter(shortcut: VoiceShortcut, time: number): boolean {
  return [...releases].some(
    ([code, at]) => at >= time && isComboCode(shortcut, code),
  )
}
