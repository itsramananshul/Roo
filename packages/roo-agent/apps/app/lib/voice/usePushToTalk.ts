import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { resolvePanelTabId } from '@/lib/browser/panelTab'
import { logError } from '@/lib/log-error'
import {
  chatDictations,
  type Dictation,
  type Dictations,
  type TranscriptInfo,
} from './dictations'
import { takeEarlyKeys } from './earlyKeys'
import { createBrowserSpeechEngine } from './engines/browserSpeechEngine'
import { createRecorderEngine } from './engines/recorderEngine'
import {
  type RecorderOptions,
  type VoiceEngine,
  VoiceError,
  type VoicePhase,
} from './engines/types'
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
import { watchTabLeft } from './tabLeft'
import { isLocalTranscriptionAvailable } from './transcriptionClient'
import { reportVoiceError } from './voiceNotices'
import {
  DEFAULT_VOICE_SETTINGS,
  readVoiceSettings,
  resolveVoiceEngine,
  resolveVoiceLanguage,
  type VoiceSettings,
  voiceSettingsStorage,
  withVoiceDefaults,
} from './voiceSettings'

export function createVoiceEngine(settings: VoiceSettings): VoiceEngine {
  return settings.engine === 'browser'
    ? createBrowserSpeechEngine({ language: resolveVoiceLanguage(settings) })
    : createRecorderEngine(currentRecorderOptions)
}

/** How a recording is to be written down by the settings of this moment. */
async function currentRecorderOptions(): Promise<RecorderOptions> {
  const settings = await readVoiceSettings()
  const { engine, providerId, model } = settings
  if (engine === 'browser') {
    throw new VoiceError(
      'unsupported',
      'The browser’s speech engine is chosen now. It can’t read recordings, so nothing was sent. Choose another engine in Settings → Voice, then try again.',
      'open-voice-settings',
    )
  }
  const language = resolveVoiceLanguage(settings)
  if (engine !== 'auto') return { target: engine, language, providerId, model }
  const resolved = resolveVoiceEngine(
    'auto',
    await isLocalTranscriptionAvailable(language),
  )
  const target = resolved === 'local' ? 'local' : 'provider'
  return { target, language, providerId, model }
}

let lastDictationId = 0

export interface PushToTalkOptions {
  /**
   * Receives each finished transcript. `hold` is true for hold-to-talk;
   * `spokenIn` is the chat that was open when the user began to speak.
   */
  onTranscript: (text: string, info: TranscriptInfo) => void
  /** The chat open now, or null while there is none. */
  chatId: string | null
  /** Where dictations wait for their words. The settings page has its own. */
  dictations?: Dictations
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
  dictations = chatDictations,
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
  const transcribing = useSyncExternalStore(
    dictations.subscribe,
    dictations.isTranscribing,
  )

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
  const sessionRef = useRef<Dictation | null>(null)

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
      const id = ++lastDictationId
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
          return null
        }
        // Let the stop path report it; only a cancel stays silent.
        throw error
      })
      sessionRef.current = { id, session, spokenIn: chatIdRef.current }
      return
    }

    const current = sessionRef.current
    sessionRef.current = null
    resetLive()
    if (!current) return
    if (effect.kind === 'cancel') {
      void current.session.then((session) => session?.cancel()).catch(() => {})
      return
    }
    void dictations.finish(current, effect.hold)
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
      if (
        swallow &&
        (tracker.isActive ||
          (event.repeat && tracker.isTypingKeyDown(event.code))) &&
        tracker.isComboKey(event.code)
      ) {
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

  // Switching to another tab hides the panel; dictation stops and keeps its
  // words instead of recording unseen.
  useEffect(
    () => watchTabLeft(() => dispatchRef.current({ type: 'tabLeft' })),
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

  // The composer is shown: finished words go there, also those from before.
  useEffect(() => {
    const detach = dictations.attach((text, info) =>
      onTranscriptRef.current(text, info),
    )
    return () => {
      detach()
      const current = sessionRef.current
      sessionRef.current = null
      if (current) void dictations.composerClosed(current, chatIdRef.current)
    }
  }, [dictations])

  return {
    settings,
    mode: machine.mode,
    /** What the live session is doing, or null when nothing is recording. */
    phase,
    interim,
    startedAt,
    /** Clips still waiting for their transcript. */
    transcribing,
    pointerDown: () => dispatch({ type: 'pointerDown', at: Date.now() }),
    pointerUp: () => dispatch({ type: 'pointerUp', at: Date.now() }),
    blur: () => dispatch({ type: 'blur' }),
  }
}
