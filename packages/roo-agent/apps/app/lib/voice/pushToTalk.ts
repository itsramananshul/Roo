/**
 * The press/hold/click state machine behind the mic button and the hotkey.
 *
 * The button serves two gestures: a short click toggles dictation on and off
 * (as it always has), while holding it records only until release. Both begin
 * the same way, so recording starts on pointer-down and the release decides:
 * released quickly means it was a click and recording continues; released
 * after a hold stops it. The hotkey is hold-only, and a tap too short to hold
 * anything is treated as an accident and discarded.
 *
 * The reducer is pure; the hook that owns the audio engine performs effects.
 */

/** A press released sooner than this is a click, not a hold. */
export const CLICK_MAX_MS = 350

/**
 * A hotkey released sooner than this is dropped: typing Option+letter or a
 * bare tap of the key must not start-and-insert anything.
 */
export const HOTKEY_MIN_HOLD_MS = 250

export type PushToTalkState =
  | { mode: 'idle' }
  /** Pointer is down; not yet known whether this is a click or a hold. */
  | { mode: 'pointer'; since: number }
  /** A click started hands-free dictation; another click stops it. */
  | { mode: 'toggle' }
  | { mode: 'hotkey'; since: number }

export type PushToTalkEvent =
  | { type: 'pointerDown'; at: number }
  | { type: 'pointerUp'; at: number }
  | { type: 'hotkeyDown'; at: number }
  | { type: 'hotkeyUp'; at: number }
  | { type: 'hotkeyInterrupt' }
  /** The window lost focus while a key or button was held. */
  | { type: 'blur' }
  /** The panel was hidden (the user switched to another tab). */
  | { type: 'hidden' }
  /** The microphone went away; what was said until then is kept. */
  | { type: 'micLost' }
  /** The engine finished on its own (error, silence, or the panel closing). */
  | { type: 'ended' }

/**
 * `stop` keeps and inserts what was said; `hold` says whether it ended a held
 * gesture, which is when auto-send applies. `cancel` discards the audio.
 */
export type PushToTalkEffect =
  | { kind: 'start' }
  | { kind: 'stop'; hold: boolean }
  | { kind: 'cancel' }
  | null

export const IDLE: PushToTalkState = { mode: 'idle' }

export function pushToTalkTransition(
  state: PushToTalkState,
  event: PushToTalkEvent,
): { state: PushToTalkState; effect: PushToTalkEffect } {
  const stay = { state, effect: null }
  switch (event.type) {
    case 'pointerDown':
      if (state.mode === 'idle') {
        return {
          state: { mode: 'pointer', since: event.at },
          effect: { kind: 'start' },
        }
      }
      // Any other press stops what is recording: a second click ends
      // dictation, and a press during a hold whose release this document
      // never saw (a panel opened by the key that mounted after the key was
      // let go, a lost `up`) must not leave the button dead until reload.
      return { state: IDLE, effect: { kind: 'stop', hold: false } }
    case 'pointerUp':
      if (state.mode !== 'pointer') return stay
      if (event.at - state.since < CLICK_MAX_MS) {
        return { state: { mode: 'toggle' }, effect: null }
      }
      return { state: IDLE, effect: { kind: 'stop', hold: true } }
    case 'hotkeyDown':
      if (state.mode === 'idle') {
        return {
          state: { mode: 'hotkey', since: event.at },
          effect: { kind: 'start' },
        }
      }
      // The hotkey also ends click-started dictation, like a second click.
      if (state.mode === 'toggle') {
        return { state: IDLE, effect: { kind: 'stop', hold: false } }
      }
      return stay
    case 'hotkeyUp':
      if (state.mode !== 'hotkey') return stay
      if (event.at - state.since < HOTKEY_MIN_HOLD_MS) {
        return { state: IDLE, effect: { kind: 'cancel' } }
      }
      return { state: IDLE, effect: { kind: 'stop', hold: true } }
    case 'hotkeyInterrupt':
      if (state.mode !== 'hotkey') return stay
      return { state: IDLE, effect: { kind: 'cancel' } }
    case 'blur':
      // Hands-free dictation survives focus changes; a hold cannot, because
      // the release will never be seen.
      if (state.mode === 'pointer' || state.mode === 'hotkey') {
        return { state: IDLE, effect: { kind: 'stop', hold: false } }
      }
      return stay
    case 'hidden':
      // Leaving the tab ends hands-free dictation too: nobody can see it is
      // recording, and its words are kept rather than sent unseen.
      if (state.mode === 'idle') return stay
      return { state: IDLE, effect: { kind: 'stop', hold: false } }
    case 'micLost':
      if (state.mode === 'idle') return stay
      return { state: IDLE, effect: { kind: 'stop', hold: false } }
    case 'ended':
      return { state: IDLE, effect: null }
  }
}

/**
 * Sends `blur` whenever the window loses focus. A held mic button needs this
 * as much as a held hotkey (the release will never be seen), so it is wired
 * regardless of whether the keyboard shortcut is enabled.
 */
export function watchWindowBlur(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  dispatch: (event: PushToTalkEvent) => void,
): () => void {
  const onBlur = () => dispatch({ type: 'blur' })
  target.addEventListener('blur', onBlur)
  return () => target.removeEventListener('blur', onBlur)
}

/** Sends `hidden` when the document becomes hidden (switching tabs). */
export function watchDocumentHidden(
  target: Pick<
    Document,
    'addEventListener' | 'removeEventListener' | 'visibilityState'
  >,
  dispatch: (event: PushToTalkEvent) => void,
): () => void {
  const onVisibility = () => {
    if (target.visibilityState === 'hidden') dispatch({ type: 'hidden' })
  }
  target.addEventListener('visibilitychange', onVisibility)
  return () => target.removeEventListener('visibilitychange', onVisibility)
}
