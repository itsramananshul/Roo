import { toast } from 'sonner'
import { logError } from '@/lib/log-error'
import { VoiceError } from './engines/types'
import { openMicPermissionPage, openMicSiteSettings } from './micPermission'
import { isMacPlatform, localEngineLabel } from './voiceSettings'

// Every voice notice uses one id, so a new one replaces the last instead of
// stacking over the message box and the mic button, and each closes itself.
const VOICE_TOAST_ID = 'voice-notice'
// Voice notices show at the top so they never cover the mic button, which
// sits at the bottom right next to the default toast corner.
const VOICE_TOAST_POSITION = 'top-center' as const
const VOICE_NO_TEXT_TOAST_MS = 6000
const VOICE_ERROR_TOAST_MS = 8000

// Two buttons beside the text would leave it a very narrow column.
const BUTTONS_BELOW_TEXT = {
  toast: 'flex-wrap! gap-y-3!',
  content: 'basis-[calc(100%-2rem)]!',
  actionButton: 'ml-0!',
}

export const VOICE_SETTINGS_URL = '/app.html#/settings/voice'

export function openVoiceSettings(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(VOICE_SETTINGS_URL) })
}

/**
 * The notice that offers the kept recordings. The notice library remembers
 * closed notices, so these must not hold on to a recording themselves.
 */
interface KeptNotice {
  id: string
  count: number
  retry: () => void
  discard: () => void
}

/**
 * Shows an engine failure with its one-click fix, if it has one. With `kept`
 * the notice stays until the recordings are tried again or thrown away.
 */
export function reportVoiceError(error: unknown, kept?: KeptNotice): void {
  if (isAbort(error)) return
  if (!(error instanceof VoiceError)) {
    logError(error, { message: 'Voice input failed unexpectedly' })
  }
  const message =
    error instanceof VoiceError
      ? error.message
      : 'Voice input failed. Try again.'
  const fix = error instanceof VoiceError ? fixFor(error) : undefined
  if (!kept) {
    toast.error(message, {
      id: VOICE_TOAST_ID,
      position: VOICE_TOAST_POSITION,
      action: fix,
      duration: VOICE_ERROR_TOAST_MS,
    })
    return
  }
  const what =
    kept.count > 1 ? `Your ${kept.count} recordings are` : 'Your recording is'
  const retry = { label: 'Try again', onClick: kept.retry }
  toast.error(`${message} ${what} kept until you close this.`, {
    id: kept.id,
    position: VOICE_TOAST_POSITION,
    // Opening the settings leaves the notice open, to try again afterwards.
    ...(fix
      ? {
          action: {
            label: fix.label,
            onClick: (event) => {
              event.preventDefault()
              fix.onClick()
            },
          },
          cancel: retry,
          classNames: BUTTONS_BELOW_TEXT,
        }
      : { action: retry }),
    onDismiss: kept.discard,
    duration: Number.POSITIVE_INFINITY,
  })
}

/** Says that a dictation held no words. */
export function reportNoWords(engine: 'browser' | 'recorder'): void {
  if (engine === 'recorder') {
    toast.info(
      `Roo didn’t hear any words in that recording. Speak a little longer, or check the input device in ${isMacPlatform() ? 'System Settings → Sound' : 'Settings → System → Sound'}.`,
      // One notice at a time that goes away on its own, so repeated
      // empty recordings don't stack notices over the composer.
      {
        id: VOICE_TOAST_ID,
        position: VOICE_TOAST_POSITION,
        duration: VOICE_NO_TEXT_TOAST_MS,
      },
    )
    return
  }
  toast.info(
    `The browser’s speech engine returned no text. If that keeps happening, switch to “${localEngineLabel(isMacPlatform())}” or your AI provider in Settings → Voice.`,
    {
      id: VOICE_TOAST_ID,
      position: VOICE_TOAST_POSITION,
      duration: VOICE_NO_TEXT_TOAST_MS,
      action: { label: 'Voice settings', onClick: openVoiceSettings },
    },
  )
}

export function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function fixFor(
  error: VoiceError,
): { label: string; onClick: () => void } | undefined {
  return error.action === 'open-permission-page'
    ? { label: 'Allow microphone', onClick: openMicPermissionPage }
    : error.action === 'open-site-settings'
      ? { label: 'Open site settings', onClick: openMicSiteSettings }
      : error.action === 'open-voice-settings'
        ? { label: 'Voice settings', onClick: openVoiceSettings }
        : undefined
}
