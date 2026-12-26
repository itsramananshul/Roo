import { defineExtensionMessaging } from '@webext-core/messaging'

/**
 * How a push-to-talk key held on a web page reaches the side panel.
 *
 *   page (voice-hotkey content script)
 *     │  runtime message `voice.pushToTalk` { phase }
 *     ▼
 *   background: records the signal for the sender's tab and opens that tab's
 *   panel if it is closed, once the key has been held long enough not to be
 *   typing (right Option and L types @ on a German keyboard)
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
  /** The panel was already open and will react. */
  | 'open'
  /** The panel was closed and has been opened; it starts once loaded. */
  | 'opened'
  /** The panel stays closed: the key was only tapped, or used for typing. */
  | 'closed'
  /** The panel could not be opened from here; the page shows a hint. */
  | 'unavailable'

interface VoiceMessagesProtocol {
  'voice.pushToTalk'(data: { phase: PushToTalkPhase }): {
    panel: PushToTalkPanelState
  }
}

const { sendMessage, onMessage } =
  defineExtensionMessaging<VoiceMessagesProtocol>()

export { onMessage as onVoiceMessage, sendMessage as sendVoiceMessage }
