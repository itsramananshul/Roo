import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { resolvePanelTabId } from '@/lib/browser/panelTab'
import { logError } from '@/lib/log-error'
import { takeEarlyKeys } from './earlyKeys'
import { createBrowserSpeechEngine } from './engines/browserSpeechEngine'
import { createRecorderEngine } from './engines/recorderEngine'
import {
  type VoiceEngine,
  VoiceError,
  type VoicePhase,
  type VoiceSession,
} from './engines/types'
import { openMicPermissionPage, openMicSiteSettings } from './micPermission'
import {
  IDLE,
  type PushToTalkEffect,
  type PushToTalkEvent,
  type PushToTalkState,
  pushToTalkTransition,
  watchWindowBlur,
} from './pushToTalk'
import { closePanelOfHold, keyThatEndedHold } from './pushToTalkHold'
import {
  PENDING_PRESS_MAX_AGE_MS,
  type PushToTalkSignal,
  pushToTalkSignalStorage,
} from './pushToTalkSignal'
import {
  HotkeyTracker,
  hasNonModifierKey,
  showsShortcutReleased,
  type VoiceShortcut,
} from './shortcut'
import { isLocalTranscriptionAvailable } from './transcriptionClient'
import {
  DEFAULT_VOICE_SETTINGS,
  isMacPlatform,
  localEngineLabel,
  readVoiceSettings,
  resolveVoiceEngine,
  resolveVoiceLanguage,
  type VoiceSettings,
  voiceSettingsStorage,
  withVoiceDefaults,
} from './voiceSettings'

// Every voice notice uses one id, so a new one replaces the last instead of
// stacking over the message box and the mic button, and each closes itself.
const VOICE_TOAST_ID = 'voice-notice'
// Voice notices show at the top so they never cover the mic button, which
// sits at the bottom right next to the default toast corner.
const VOICE_TOAST_POSITION = 'top-center' as const
const VOICE_NO_TEXT_TOAST_MS = 6000
const VOICE_ERROR_TOAST_MS = 8000

export const VOICE_SETTINGS_URL = '/app.html#/settings/voice'

export function openVoiceSettings(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(VOICE_SETTINGS_URL) })
}

export function createVoiceEngine(settings: VoiceSettings): VoiceEngine {
  const language = resolveVoiceLanguage(settings)
  if (settings.engine === 'browser') {
    return createBrowserSpeechEngine({ language })
  }
  return createRecorderEngine({
    target:
      settings.engine === 'auto'
        ? async () => {
            const engine = resolveVoiceEngine(
              'auto',
              await isLocalTranscriptionAvailable(language),
            )
            return engine === 'local' ? 'local' : 'provider'
          }
        : settings.engine,
    language,
    providerId: settings.providerId,
    model: settings.model,
  })
}

/** Shows an engine failure with its one-click fix, if it has one. */
export function reportVoiceError(error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  if (!(error instanceof VoiceError)) {
    logError(error, { message: 'Voice input failed unexpectedly' })
    toast.error('Voice input failed. Try again.', {
      id: VOICE_TOAST_ID,
      position: VOICE_TOAST_POSITION,
      duration: VOICE_ERROR_TOAST_MS,
    })
    return
  }
  const action =
    error.action === 'open-permission-page'
      ? { label: 'Allow microphone', onClick: openMicPermissionPage }
      : error.action === 'open-site-settings'
        ? { label: 'Open site settings', onClick: openMicSiteSettings }
        : error.action === 'open-voice-settings'
          ? { label: 'Voice settings', onClick: openVoiceSettings }
          : undefined
  toast.error(error.message, {
    id: VOICE_TOAST_ID,
    position: VOICE_TOAST_POSITION,
    action,
    duration: VOICE_ERROR_TOAST_MS,
  })
}

export interface PushToTalkOptions {
  /**
   * Receives each finished transcript. `hold` is true for hold-to-talk;
   * `spokenIn` is the chat that was open when the user began to speak.
   */
  onTranscript: (
    text: string,
    info: { hold: boolean; spokenIn: string | null },
  ) => void
  /** The chat open now, or null while there is none. */
  chatId: string | null
  /**
   * Also react to the hotkey pressed on a web page (relayed by the
   * background). Only the side panel sets this; it knows its tab.
   */
  listenToPageHotkey?: boolean
  /** False while something else owns the keyboard (the shortcut recorder). */
  hotkeyEnabled?: boolean
}

/**
 * Owns one push-to-talk control: the state machine, the active engine session,
 * the panel's own hotkey listener and, in the side panel, hotkey presses
 * relayed from the page. Several sessions can overlap (speak again while the
 * last clip is still transcribing); each inserts its own text when done.
 */
export function usePushToTalk({
  onTranscript,
  chatId,
  listenToPageHotkey = false,
  hotkeyEnabled = true,
}: PushToTalkOptions) {
  const [settings, setSettings] = useState<VoiceSettings>(
    DEFAULT_VOICE_SETTINGS,
  )
  const [machine, setMachine] = useState<PushToTalkState>(IDLE)
  const [phase, setPhase] = useState<VoicePhase | null>(null)
  const [interim, setInterim] = useState('')
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [transcribing, setTranscribing] = useState(0)

  const machineRef = useRef<PushToTalkState>(IDLE)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  /** The user's settings once read; until then `settings` holds the defaults. */
  const loadedSettingsRef = useRef<VoiceSettings | null>(null)
  const onTranscriptRef = useRef(onTranscript)
  onTranscriptRef.current = onTranscript
  const chatIdRef = useRef(chatId)
  chatIdRef.current = chatId
  /** The live session; a newer start replaces it. */
  const sessionRef = useRef<{
    id: number
    session: Promise<VoiceSession | null>
    spokenIn: string | null
  } | null>(null)
  const nextId = useRef(0)

  useEffect(() => {
    const load = (next: VoiceSettings) => {
      loadedSettingsRef.current = next
      setSettings(next)
    }
    readVoiceSettings()
      .then(load)
      .catch((error) =>
        logError(error, { message: 'Could not read the voice settings' }),
      )
    return voiceSettingsStorage.watch((next) => load(withVoiceDefaults(next)))
  }, [])

  const resetLive = () => {
    setPhase(null)
    setInterim('')
    setStartedAt(null)
  }

  const perform = (effect: PushToTalkEffect) => {
    if (!effect) return
    if (effect.kind === 'start') {
      const id = ++nextId.current
      const isCurrent = () => sessionRef.current?.id === id
      setInterim('')
      setStartedAt(Date.now())
      setPhase('starting')
      const start = (chosen: VoiceSettings) =>
        createVoiceEngine(chosen).start({
          onPhase: (next) => {
            if (isCurrent()) setPhase(next)
          },
          onInterim: (text) => {
            if (isCurrent()) setInterim(text)
          },
          onEnded: (error) => {
            if (!isCurrent()) return
            if (error) reportVoiceError(error)
            dispatch({ type: 'ended' })
            resetLive()
          },
          onMicLost: () => {
            if (isCurrent()) dispatch({ type: 'micLost' })
          },
        })
      // Never record with the defaults: the audio could go to an engine the
      // user did not choose. A press that ends before the settings are read
      // records nothing.
      const loaded = loadedSettingsRef.current
      const session = (
        loaded
          ? start(loaded)
          : readVoiceSettings().then((chosen) =>
              isCurrent() ? start(chosen) : null,
            )
      ).catch((error: unknown) => {
        if (isCurrent()) {
          reportVoiceError(error)
          dispatch({ type: 'ended' })
          resetLive()
        }
        return null
      })
      sessionRef.current = { id, session, spokenIn: chatIdRef.current }
      return
    }

    const current = sessionRef.current
    sessionRef.current = null
    resetLive()
    if (!current) return
    if (effect.kind === 'cancel') {
      void current.session.then((session) => session?.cancel())
      return
    }
    setTranscribing((count) => count + 1)
    void current.session
      .then(async (session) => {
        if (!session) return
        const text = await session.stop()
        if (text) {
          onTranscriptRef.current(text, {
            hold: effect.hold,
            spokenIn: current.spokenIn,
          })
        } else if (settingsRef.current.engine !== 'browser') {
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
        } else {
          toast.info(
            `The browser’s speech engine returned no text. If that keeps happening, switch to “${localEngineLabel(isMacPlatform())}” or your AI provider in Settings → Voice input.`,
            {
              id: VOICE_TOAST_ID,
              position: VOICE_TOAST_POSITION,
              duration: VOICE_NO_TEXT_TOAST_MS,
              action: { label: 'Voice settings', onClick: openVoiceSettings },
            },
          )
        }
      })
      .catch(reportVoiceError)
      .finally(() => setTranscribing((count) => count - 1))
  }

  /** The tab whose panel the hold going on has opened, if it opened one. */
  const openedForTabRef = useRef<number | null>(null)
  const dispatch = (event: PushToTalkEvent) => {
    const { state, effect } = pushToTalkTransition(machineRef.current, event)
    machineRef.current = state
    if (state.mode !== 'hotkey') openedForTabRef.current = null
    setMachine(state)
    perform(effect)
  }
  const dispatchRef = useRef(dispatch)
  dispatchRef.current = dispatch

  // Hotkey while this document (side panel or settings page) has focus.
  useEffect(() => {
    if (!settings.shortcutEnabled || !hotkeyEnabled) return
    const tracker = new HotkeyTracker(settings.shortcut)
    const swallow = hasNonModifierKey(settings.shortcut)
    const onKeyDown = (event: KeyboardEvent) => {
      const edge = tracker.keyDown(event)
      if (edge === 'press') {
        dispatchRef.current({ type: 'hotkeyDown', at: Date.now() })
      }
      if (edge === 'interrupt') dispatchRef.current({ type: 'hotkeyInterrupt' })
      if (
        machineRef.current.mode === 'hotkey' &&
        !event.repeat &&
        !tracker.isActive &&
        !tracker.isComboKey(event.code) &&
        // Let go unseen: the key is typed in here, and endWhenReleased stops.
        !showsShortcutReleased(event, settings.shortcut)
      ) {
        // The press began on the page, so the tracker here doesn't know it:
        // another key means typing all the same. It was meant for the page,
        // which gets the focus back if this hold took it away.
        const tabId = openedForTabRef.current
        dispatchRef.current({ type: 'hotkeyInterrupt' })
        if (tabId !== null) event.preventDefault()
        void closePanelOfHold(tabId)
      }
      if (swallow && tracker.isActive && tracker.isComboKey(event.code)) {
        event.preventDefault()
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (tracker.keyUp(event) === 'release') {
        dispatchRef.current({ type: 'hotkeyUp', at: Date.now() })
      } else if (
        machineRef.current.mode === 'hotkey' &&
        tracker.isComboKey(event.code)
      ) {
        // The press began on the page and focus moved here mid-hold (the
        // press opened this panel): this document sees only the release.
        dispatchRef.current({ type: 'hotkeyUp', at: Date.now() })
      }
    }
    // The blur itself is dispatched by the effect below, shortcut or not.
    const onBlur = () => tracker.reset()
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [settings.shortcutEnabled, settings.shortcut, hotkeyEnabled])

  // Losing focus ends a hold, from the mic button as well as the hotkey, so
  // this does not depend on the shortcut being enabled.
  useEffect(
    () => watchWindowBlur(window, (event) => dispatchRef.current(event)),
    [],
  )

  // Hotkey held on the web page this panel belongs to, relayed through the
  // background. A panel opened by that very press finds it pending on mount.
  useEffect(() => {
    if (!listenToPageHotkey) return
    let tabId: number | undefined
    let lastSeq = -1
    let disposed = false
    let stopChecking = () => {}
    // Nothing follows a `blur` from the page, so it would stay pending and
    // start another recording when this panel or its message box reopens.
    const markBlurHandled = () => void pushToTalkSignalStorage.setValue(null)
    // The key may have been let go after the page lost the focus and before
    // this document saw any key. No keyup comes then, so the first key or mouse
    // event that shows it is up ends the hold. As after any release nobody saw,
    // the text is kept but not sent.
    const endWhenReleased = (shortcut: VoiceShortcut) => {
      stopChecking()
      const hold = machineRef.current
      if (hold.mode !== 'hotkey') return
      const tracker = new HotkeyTracker(shortcut)
      const check = (event: KeyboardEvent | PointerEvent) => {
        if (machineRef.current !== hold) {
          stopChecking()
        } else if (showsShortcutReleased(event, shortcut)) {
          stopChecking()
          const seen =
            event.type === 'keyup' &&
            tracker.isComboKey((event as KeyboardEvent).code)
          dispatchRef.current(
            seen ? { type: 'hotkeyUp', at: Date.now() } : { type: 'blur' },
          )
        }
      }
      const types = ['keydown', 'keyup', 'pointermove'] as const
      for (const type of types) window.addEventListener(type, check, true)
      stopChecking = () => {
        for (const type of types) window.removeEventListener(type, check, true)
      }
    }
    const apply = (signal: PushToTalkSignal | null) => {
      if (!signal || signal.tabId !== tabId || signal.seq === lastSeq) return
      lastSeq = signal.seq
      const at = Date.now()
      if (signal.phase === 'down') {
        openedForTabRef.current = null
        dispatchRef.current({ type: 'hotkeyDown', at })
      }
      if (signal.phase === 'up') dispatchRef.current({ type: 'hotkeyUp', at })
      if (signal.phase === 'cancel') {
        dispatchRef.current({ type: 'hotkeyInterrupt' })
      }
      if (signal.phase === 'blur') {
        markBlurHandled()
        // Focus here means this panel took it mid-hold; the key's release
        // arrives as a keyup in this document instead.
        if (document.hasFocus()) endWhenReleased(settingsRef.current.shortcut)
        else dispatchRef.current({ type: 'blur' })
      }
    }
    const unwatch = pushToTalkSignalStorage.watch(apply)
    resolvePanelTabId()
      .then(async (resolved) => {
        if (disposed || resolved === undefined) return
        tabId = resolved
        const [pending, stored] = await Promise.all([
          pushToTalkSignalStorage.getValue(),
          readVoiceSettings(),
        ])
        if (disposed) return
        // Recording may start below, before the settings read on mount are
        // rendered.
        settingsRef.current = stored
        loadedSettingsRef.current = stored
        const { shortcut } = stored
        const ending = keyThatEndedHold(takeEarlyKeys(), shortcut)
        // With a lower seq, a newer signal came in meanwhile and was applied.
        if (pending?.tabId !== resolved || pending.seq <= lastSeq) return
        const isRecent = Date.now() - pending.at < PENDING_PRESS_MAX_AGE_MS
        const starts = isRecent && !ending
        const openedForTab = pending.opensPanel ? resolved : null
        if (starts && pending.phase === 'down') {
          apply(pending)
          openedForTabRef.current = openedForTab
          return
        }
        lastSeq = pending.seq
        if (pending.phase !== 'blur') return
        markBlurHandled()
        if (isRecent && ending === 'typing') {
          void closePanelOfHold(openedForTab)
        }
        if (starts && document.hasFocus()) {
          // Opened by the press and took focus from the page, key still held.
          openedForTabRef.current = openedForTab
          dispatchRef.current({ type: 'hotkeyDown', at: Date.now() })
          endWhenReleased(shortcut)
        }
      })
      .catch((error) =>
        logError(error, { message: 'Could not take up the hold on the page' }),
      )
    return () => {
      disposed = true
      stopChecking()
      unwatch()
    }
  }, [listenToPageHotkey])

  // Unmount (panel closed) drops whatever is still recording.
  useEffect(
    () => () => {
      const current = sessionRef.current
      sessionRef.current = null
      void current?.session.then((session) => session?.cancel())
    },
    [],
  )

  return {
    settings,
    mode: machine.mode,
    /** What the live session is doing, or null when nothing is recording. */
    phase,
    interim,
    startedAt,
    /** Clips still waiting for their transcript. */
    transcribing: transcribing > 0,
    pointerDown: () => dispatch({ type: 'pointerDown', at: Date.now() }),
    pointerUp: () => dispatch({ type: 'pointerUp', at: Date.now() }),
    blur: () => dispatch({ type: 'blur' }),
  }
}
