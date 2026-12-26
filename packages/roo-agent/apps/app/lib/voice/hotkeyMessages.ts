import { defineExtensionMessaging } from '@webext-core/messaging'

/**
 * How a push-to-talk key held on a web page reaches the side panel.
 *
 * The page reports the key twice: `down` at once, and `held` when it has been
 * down alone for HOTKEY_MIN_HOLD_MS. An open panel records from `down`, so no
 * word is lost. A closed one is only opened by `held`: opening it takes the
 * focus from the page, and the same key types characters (@ is Option+L on a
 * German Mac, AltGr+Q on Windows).
 *
 *   page (voice-hotkey content script)
 *     │  runtime message `voice.pushToTalk` { phase }
 *     ▼
 *   background: records the signal for the sender's tab, opens that tab's
 *   panel on `held` if it is closed, and closes it again on `cancel`
 *     │  session storage `voice.pushToTalk` { tabId, phase, seq, at }
 *     │  (pushToTalkSignal.ts)
 *     ▼
 *   side panel for that tab: starts / stops / cancels recording
 *
 * Storage rather than a message for the last hop because the panel may not be
 * running yet: one opened by the key press reads the pending `down` when it
 * mounts. Recording always happens in the panel, the extension page that holds
 * the microphone permission; a content script would ask the page's origin.
 */

/**
 * `blur` is not `up`: the page also loses focus when the press opens the side
 * panel, which takes focus while the key is still held. The panel decides:
 * if it has focus, it keeps recording and watches for the key's release
 * itself; otherwise the user went elsewhere and recording stops.
 */
export type PushToTalkPhase = 'down' | 'up' | 'cancel' | 'blur'

export type PushToTalkPanelState =
  /** The panel is closed, and stays so until the key counts as held. */
  | 'closed'
  /** The panel was already open and will react. */
  | 'open'
  /** The panel was closed and has been opened; it starts once loaded. */
  | 'opened'
  /** The panel could not be opened from here; the page shows a hint. */
  | 'unavailable'

interface VoiceMessagesProtocol {
  'voice.pushToTalk'(data: { phase: PushToTalkPhase | 'held' }): {
    panel: PushToTalkPanelState
  }
}

const { sendMessage, onMessage } =
  defineExtensionMessaging<VoiceMessagesProtocol>()

export { onMessage as onVoiceMessage, sendMessage as sendVoiceMessage }
