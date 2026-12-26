import {
  type PushToTalkPhase,
  sendVoiceMessage,
} from '@/lib/voice/hotkeyMessages'
import { HOTKEY_MIN_HOLD_MS } from '@/lib/voice/pushToTalk'
import { HotkeyTracker, hasNonModifierKey } from '@/lib/voice/shortcut'
import {
  readVoiceSettings,
  type VoiceSettings,
  voiceSettingsStorage,
  withVoiceDefaults,
} from '@/lib/voice/voiceSettings'

/**
 * Push-to-talk while a web page has focus.
 *
 * Watches the page's keyboard for the hold-to-talk combo from voice settings
 * and tells the background when it goes down and up; the side panel does the
 * recording (see lib/voice/hotkeyMessages.ts). Runs in every frame, because
 * keys go to whichever frame has focus. Chromium never runs content scripts on
 * chrome:// pages, the New Tab page, the Web Store or the PDF viewer, so the
 * shortcut cannot work there; the settings page says so.
 */
export default defineContentScript({
  matches: ['*://*/*'],
  allFrames: true,
  runAt: 'document_start',
  async main() {
    let settings: VoiceSettings = await readVoiceSettings()
    const tracker = new HotkeyTracker(settings.shortcut)

    const send = (phase: PushToTalkPhase | 'held') => {
      sendVoiceMessage('voice.pushToTalk', { phase })
        .then((reply) => {
          if (phase === 'held' && reply?.panel === 'unavailable') {
            showHint(
              'Roo couldn’t open its side panel here. Open it (click the Roo icon), then hold the key again.',
            )
          }
        })
        .catch(() => {
          // The extension was reloaded or updated: this page's script is
          // orphaned until the page reloads.
          if (phase === 'held') {
            showHint('Reload this page to use push-to-talk here.')
          }
        })
    }

    // Until the key has been held alone for a moment it may be the start of a
    // character such as @, and nothing may happen that the user would notice.
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    const press = () => {
      send('down')
      holdTimer = setTimeout(() => {
        holdTimer = undefined
        send('held')
      }, HOTKEY_MIN_HOLD_MS)
    }
    const end = (phase: Exclude<PushToTalkPhase, 'down'>) => {
      const tooShort = holdTimer !== undefined
      clearTimeout(holdTimer)
      holdTimer = undefined
      // `blur` lets a panel that has the focus go on recording. This press
      // opened none, so one opened now by other means must not start.
      send(tooShort && phase === 'blur' ? 'cancel' : phase)
    }

    voiceSettingsStorage.watch((next) => {
      settings = withVoiceDefaults(next)
      // A change mid-hold must not leave the panel recording.
      if (tracker.setShortcut(settings.shortcut) === 'release') end('cancel')
    })

    const onKeyDown = (event: KeyboardEvent) => {
      if (!settings.shortcutEnabled) return
      const edge = tracker.keyDown(event)
      if (edge === 'press') press()
      if (edge === 'interrupt') end('cancel')
      // A combo with a typing key (e.g. Space) would also type it into the
      // page; swallow it while the combo is held. Modifier-only combos type
      // nothing, so the page keeps its events.
      if (
        (edge === 'press' || tracker.isActive) &&
        hasNonModifierKey(settings.shortcut) &&
        tracker.isComboKey(event.code)
      ) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (tracker.keyUp(event) === 'release') end('up')
    }

    const onBlur = () => {
      // The panel this press opened may be what took focus; it decides.
      if (tracker.reset() === 'release') end('blur')
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') onBlur()
    })
  },
})

let hintTimer: ReturnType<typeof setTimeout> | undefined

/** A small self-contained notice; a shadow root keeps page CSS out. */
function showHint(message: string) {
  if (window.top !== window) return
  const host = document.createElement('roo-voice-hint')
  const root = host.attachShadow({ mode: 'closed' })
  const box = document.createElement('div')
  box.textContent = message
  box.setAttribute('role', 'status')
  box.style.cssText = [
    'position:fixed',
    'left:50%',
    'bottom:24px',
    'transform:translateX(-50%)',
    'z-index:2147483647',
    'max-width:min(420px,calc(100vw - 32px))',
    'padding:10px 14px',
    'border-radius:10px',
    'background:#1f1f1f',
    'color:#fff',
    'font:13px/1.4 system-ui,-apple-system,sans-serif',
    'box-shadow:0 6px 24px rgba(0,0,0,.25)',
  ].join(';')
  root.append(box)
  document.querySelectorAll('roo-voice-hint').forEach((old) => {
    old.remove()
  })
  ;(document.body ?? document.documentElement).append(host)
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => host.remove(), 5000)
}
