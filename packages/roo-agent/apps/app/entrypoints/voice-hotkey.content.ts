import {
  type PushToTalkPhase,
  sendVoiceMessage,
} from '@/lib/voice/hotkeyMessages'
import {
  HotkeyTracker,
  hasNonModifierKey,
  showsShortcutReleased,
} from '@/lib/voice/shortcut'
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
 * keys go to whichever frame has focus, including about:blank, srcdoc and blob
 * frames (page editors often live in those). Chromium never runs content
 * scripts on chrome:// pages, the New Tab page, the Web Store or the PDF
 * viewer, so the shortcut cannot work there; the settings page says so.
 */
export default defineContentScript({
  matches: ['*://*/*'],
  allFrames: true,
  matchAboutBlank: true,
  matchOriginAsFallback: true,
  runAt: 'document_start',
  async main() {
    let settings: VoiceSettings = await readVoiceSettings()
    const tracker = new HotkeyTracker(settings.shortcut)

    const send = (phase: PushToTalkPhase) => {
      sendVoiceMessage('voice.pushToTalk', { phase })
        .then((reply) => {
          if (phase === 'down' && reply?.panel === 'unavailable') {
            showHint(
              'Roo couldn’t open its side panel here. Open it (click the Roo icon), then hold the key again.',
            )
          }
        })
        .catch(() => {
          // The extension was reloaded or updated: this page's script is
          // orphaned until the page reloads.
          if (phase === 'down') {
            showHint('Reload this page to use push-to-talk here.')
          }
        })
    }

    voiceSettingsStorage.watch((next) => {
      settings = withVoiceDefaults(next)
      // A change mid-hold must not leave the panel recording.
      if (tracker.setShortcut(settings.shortcut) === 'release') send('cancel')
    })

    // Only real events count. The page can dispatch made-up ones, and must not
    // be able to turn the microphone on or off with them.
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted) return
      if (!settings.shortcutEnabled) return
      const edge = tracker.keyDown(event)
      if (edge === 'press') {
        window.removeEventListener('pointermove', onPointerMove, true)
        send('down')
      }
      if (edge === 'interrupt') send('cancel')
      // A combo with a typing key (e.g. Space) would also type it into the
      // page; swallow it while the combo is held. Modifier-only combos type
      // nothing, so the page keeps its events.
      if (
        (edge === 'press' ||
          tracker.isActive ||
          (event.repeat && tracker.isTypingKeyDown(event.code))) &&
        hasNonModifierKey(settings.shortcut) &&
        tracker.isComboKey(event.code)
      ) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (!event.isTrusted) return
      if (tracker.keyUp(event) === 'release') send('up')
    }

    // A key let go while the panel was still loading is reported to nobody,
    // and the panel would record on and on. The panel looks out for signs of
    // that itself, but the pointer is usually still over the page.
    const onPointerMove = (event: PointerEvent) => {
      if (!event.isTrusted) return
      if (!showsShortcutReleased(event, settings.shortcut)) return
      window.removeEventListener('pointermove', onPointerMove, true)
      send('cancel')
    }

    const onBlur = (event: Event) => {
      if (!event.isTrusted) return
      // The panel this press opened may be what took focus; it decides.
      if (tracker.reset() !== 'release') return
      send('blur')
      window.addEventListener('pointermove', onPointerMove, true)
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', (event) => {
      if (document.visibilityState === 'hidden') onBlur(event)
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
