/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import {
  type RecorderOptions,
  VoiceError,
  type VoiceSession,
} from './engines/types'
import type { PushToTalkSignal } from './pushToTalkSignal'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})
let focused = true
Object.defineProperty(dom.document, 'hasFocus', { value: () => focused })

const errors: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => errors.push(message),
    info: () => {},
    dismiss: () => {},
  },
}))
/** Stands for the read of the settings: slow or failing if a test says so. */
let settingsRead: Promise<void> = Promise.resolve()
let chosenEngine = 'provider'
let shortcutKeys = ['AltRight']
mock.module('./voiceSettings', () => {
  const settings = {
    get engine() {
      return chosenEngine
    },
    get shortcut() {
      return shortcutKeys
    },
    shortcutEnabled: true,
  }
  return {
    DEFAULT_VOICE_SETTINGS: { ...settings, engine: 'auto' },
    isMacPlatform: () => true,
    localEngineLabel: () => 'This Mac',
    readVoiceSettings: () => settingsRead.then(() => settings),
    resolveVoiceEngine: () => 'provider',
    resolveVoiceLanguage: () => 'en',
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})
const THIS_TAB = 1
mock.module('@/lib/browser/panelTab', () => ({
  resolvePanelTabId: async () => THIS_TAB,
}))
let stored: PushToTalkSignal | null = null
let notify: (signal: PushToTalkSignal | null) => void = () => {}
mock.module('./pushToTalkSignal', () => ({
  PENDING_PRESS_MAX_AGE_MS: 10_000,
  pushToTalkSignalStorage: {
    watch: (listener: typeof notify) => {
      notify = listener
      return () => {
        notify = () => {}
      }
    },
    getValue: async () => stored,
    setValue: async (signal: PushToTalkSignal | null) => {
      stored = signal
      notify(signal)
    },
  },
}))
mock.module('./micPermission', () => ({
  openMicPermissionPage: () => {},
  openMicSiteSettings: () => {},
  queryMicPermission: async () => 'granted',
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))
let closed: number[] = []
mock.module('@/lib/browser/toggleSidePanel', () => ({
  closeSidePanel: async ({ tabId }: { tabId: number }) => {
    closed.push(tabId)
  },
}))
let started = 0
let recording = 0
let usedEngine: unknown
let startFailure: { error: Error; afterMs: number } | undefined
mock.module('./engines/recorderEngine', () => ({
  createRecorderEngine: (currentOptions: () => Promise<RecorderOptions>) => ({
    start: async (): Promise<VoiceSession> => {
      if (startFailure) {
        const failure = startFailure
        await new Promise((resolve) => setTimeout(resolve, failure.afterMs))
        throw failure.error
      }
      started++
      recording++
      usedEngine = (await currentOptions()).target
      return {
        stop: async () => {
          recording--
          return 'spoken words'
        },
        cancel: () => {
          recording--
        },
      }
    },
  }),
}))

mock.module('./engines/browserSpeechEngine', () => ({
  createBrowserSpeechEngine: () => ({
    start: async (): Promise<VoiceSession> => {
      usedEngine = 'browser'
      return { stop: async () => '', cancel: () => {} }
    },
  }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { usePushToTalk } = await import('./usePushToTalk')

let mode = ''
let button: Pick<
  ReturnType<typeof usePushToTalk>,
  'pointerDown' | 'pointerUp' | 'blur'
>
let transcripts: { text: string; hold: boolean }[] = []
function MessageBox() {
  const talk = usePushToTalk({
    onTranscript: (text, { hold }) => transcripts.push({ text, hold }),
    chatId: null,
    listenToPageHotkey: true,
  })
  mode = talk.mode
  button = talk
  return null
}

let root: ReturnType<typeof createRoot> | undefined
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 5)))
const openMessageBox = async () => {
  root = createRoot(document.createElement('div'))
  await act(async () => root?.render(createElement(MessageBox)))
  await settle()
}
const closeMessageBox = async () => {
  await act(async () => root?.unmount())
  root = undefined
}
let seq = 0
const signal = (
  phase: PushToTalkSignal['phase'],
  tabId = THIS_TAB,
  opensPanel = true,
): PushToTalkSignal => ({
  tabId,
  phase,
  seq: ++seq,
  at: Date.now(),
  opensPanel,
})
const relay = async (next: PushToTalkSignal) => {
  stored = next
  await act(async () => notify(next))
  await settle()
}

beforeEach(() => {
  stored = null
  settingsRead = Promise.resolve()
  chosenEngine = 'provider'
  shortcutKeys = ['AltRight']
  usedEngine = undefined
  started = 0
  recording = 0
  startFailure = undefined
  errors.length = 0
  closed = []
  focused = true
  transcripts = []
})
afterEach(async () => {
  // However the hold ended, the microphone is off.
  if (mode === 'idle') expect(recording).toBe(0)
  await closeMessageBox()
  expect(recording).toBe(0)
})

describe('a hold on the page that this panel took the focus from', () => {
  it('goes on in the panel the key opened', async () => {
    stored = signal('blur')
    await openMessageBox()

    expect({ started, mode }).toEqual({ started: 1, mode: 'hotkey' })
  })

  it('is written down by the engine the user chose', async () => {
    stored = signal('blur')
    await openMessageBox()

    expect(usedEngine).toBe('provider')
  })

  it('is not recorded for a provider when the browser is to listen', async () => {
    chosenEngine = 'browser'
    stored = signal('blur')
    await openMessageBox()

    expect({ started, usedEngine }).toEqual({
      started: 0,
      usedEngine: 'browser',
    })
  })

  it('waits for the settings before it records', async () => {
    let finishReading = () => {}
    settingsRead = new Promise((resolve) => {
      finishReading = resolve
    })
    await openMessageBox()
    await act(async () => button.pointerDown())
    expect(started).toBe(0)
    finishReading()
    await settle()

    expect({ started, usedEngine }).toEqual({
      started: 1,
      usedEngine: 'provider',
    })
  })

  it('records nothing if let go before the settings are read', async () => {
    let finishReading = () => {}
    settingsRead = new Promise((resolve) => {
      finishReading = resolve
    })
    await openMessageBox()
    await act(async () => button.pointerDown())
    await act(async () => button.blur())
    finishReading()
    await settle()

    expect({ started, mode }).toEqual({ started: 0, mode: 'idle' })
  })

  it('records nothing if the settings cannot be read', async () => {
    settingsRead = Promise.reject(new Error('no storage'))
    settingsRead.catch(() => {})
    stored = signal('blur')
    await openMessageBox()
    await act(async () => button.pointerDown())
    await settle()

    expect({ started, mode }).toEqual({ started: 0, mode: 'idle' })
  })

  it('does not start a recording in the panel of another tab', async () => {
    const elsewhere = signal('blur', 2)
    stored = elsewhere
    await openMessageBox()

    expect(started).toBe(0)
    expect(stored).toBe(elsewhere)
  })

  it('is not taken up again when the message box comes back', async () => {
    stored = signal('blur')
    await openMessageBox()
    await closeMessageBox()
    await openMessageBox()

    expect(started).toBe(1)
  })

  it('is not taken up again after an open panel recorded it', async () => {
    await openMessageBox()
    await relay(signal('down'))
    await relay(signal('blur'))
    expect(mode).toBe('hotkey')
    await closeMessageBox()
    await openMessageBox()

    expect(started).toBe(1)
  })
})

/** A key or mouse event as the browser sends it, with only Alt up or down. */
const input = (type: string, altKey: boolean, code?: string) =>
  Object.assign(new dom.window.Event(type), {
    code,
    altKey,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
  }) as unknown as KeyboardEvent
const send = async (event: KeyboardEvent) => {
  await act(async () => {
    window.dispatchEvent(event)
  })
  await settle()
}

describe('a key that opened the panel and was let go meanwhile', () => {
  afterEach(() => {
    window.rooTakeEarlyKeys = undefined
  })

  it('records nothing if the loading panel saw it', async () => {
    window.rooTakeEarlyKeys = () => [input('keyup', false, 'AltRight')]
    stored = signal('blur')
    await openMessageBox()

    expect({ started, mode }).toEqual({ started: 0, mode: 'idle' })
  })

  it('stops recording at the first sign that it is up', async () => {
    stored = signal('blur')
    await openMessageBox()
    await send(input('pointermove', true))
    expect(mode).toBe('hotkey')
    await send(input('pointermove', false))

    expect(mode).toBe('idle')
    expect(transcripts).toEqual([{ text: 'spoken words', hold: false }])
  })

  it('drops the recording when a character is typed with the key', async () => {
    stored = signal('blur')
    await openMessageBox()
    await send(input('keydown', true, 'KeyL'))

    expect({ started, mode }).toEqual({ started: 1, mode: 'idle' })
    expect(transcripts).toEqual([])
    // The page gets the focus back.
    expect(closed).toEqual([THIS_TAB])
  })

  it('closes again if a character came while the panel was loading', async () => {
    window.rooTakeEarlyKeys = () => [
      input('keydown', true, 'KeyL'),
      input('keyup', false, 'AltRight'),
    ]
    stored = signal('blur')
    await openMessageBox()

    expect({ started, closed }).toEqual({ started: 0, closed: [THIS_TAB] })
  })

  it('leaves a panel open that was open before the hold', async () => {
    await openMessageBox()
    await relay(signal('down'))
    await relay(signal('blur'))
    await send(input('keydown', true, 'KeyL'))

    expect({ mode, closed }).toEqual({ mode: 'idle', closed: [] })
  })

  it('leaves it open too if the message box came back during the hold', async () => {
    stored = signal('blur', THIS_TAB, false)
    await openMessageBox()
    expect(mode).toBe('hotkey')
    await send(input('keydown', true, 'KeyL'))

    expect({ mode, closed }).toEqual({ mode: 'idle', closed: [] })
  })

  it('leaves a panel open that a long finished hold had opened', async () => {
    window.rooTakeEarlyKeys = () => [input('keydown', true, 'KeyL')]
    stored = { ...signal('blur'), at: Date.now() - 60_000 }
    await openMessageBox()

    expect({ started, closed }).toEqual({ started: 0, closed: [] })
  })

  it('keeps the words when a key shows that it was let go unseen', async () => {
    stored = signal('blur')
    await openMessageBox()
    await send(input('keydown', false, 'KeyE'))

    expect(transcripts).toEqual([{ text: 'spoken words', hold: false }])
    expect(closed).toEqual([])
  })

  it('leaves a later recording alone', async () => {
    stored = signal('blur')
    await openMessageBox()
    await act(async () => window.dispatchEvent(new dom.window.Event('blur')))
    await relay(signal('down'))
    await send(input('pointermove', false))

    expect({ started, mode }).toEqual({ started: 2, mode: 'hotkey' })
  })
})

describe('hands-free dictation while the panel is hidden', () => {
  let isTabActive = true
  let visibility = 'visible'
  let activated: () => void = () => {}
  beforeEach(() => {
    isTabActive = true
    visibility = 'visible'
    Object.defineProperty(dom.document, 'visibilityState', {
      get: () => visibility,
      configurable: true,
    })
    Object.assign(globalThis, {
      chrome: {
        tabs: {
          getCurrent: async () => undefined,
          get: async (id: number) => ({ id, active: isTabActive }),
          onActivated: {
            addListener: (listener: () => void) => {
              activated = listener
            },
            removeListener: () => {
              activated = () => {}
            },
          },
        },
      },
    })
  })
  afterEach(() => {
    Object.assign(globalThis, { chrome: undefined })
  })
  const startDictating = async () => {
    await openMessageBox()
    await act(async () => {
      button.pointerDown()
      button.pointerUp()
    })
    await settle()
    expect(mode).toBe('toggle')
  }
  const hide = async () => {
    visibility = 'hidden'
    await act(async () =>
      document.dispatchEvent(new dom.window.Event('visibilitychange')),
    )
    await settle()
  }

  it('stops and keeps the words when another tab is opened', async () => {
    await startDictating()
    isTabActive = false
    await hide()
    expect(mode).toBe('idle')
    expect(transcripts).toEqual([{ text: 'spoken words', hold: false }])
  })

  it('goes on while another window covers this one', async () => {
    await startDictating()
    await hide()
    expect(mode).toBe('toggle')

    // The tab is changed while the window is still covered.
    isTabActive = false
    await act(async () => activated())
    await settle()
    expect(mode).toBe('idle')
    expect(transcripts).toEqual([{ text: 'spoken words', hold: false }])
  })
})

it('shows the microphone error even when it arrives after the user stopped', async () => {
  startFailure = {
    error: new VoiceError(
      'mic-blocked',
      'The microphone is blocked for Roo.',
      'open-site-settings',
    ),
    afterMs: 40,
  }
  await openMessageBox()
  await act(async () => {
    button.pointerDown()
    button.pointerUp()
  })
  await settle()
  // A second press stops the dictation that is still waiting for the mic.
  await act(async () => button.pointerDown())
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 70)))
  await settle()

  expect(errors).toEqual(['The microphone is blocked for Roo.'])
})

it('swallows repeats of a typing key after its modifier was released first', async () => {
  shortcutKeys = ['Control', 'Space']
  await openMessageBox()
  const event = (
    type: string,
    code: string,
    extra: Record<string, unknown> = {},
  ) =>
    Object.assign(new dom.window.Event(type, { cancelable: true }), {
      code,
      repeat: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...extra,
    }) as unknown as KeyboardEvent
  await send(event('keydown', 'ControlLeft', { ctrlKey: true }))
  const pressedSpace = event('keydown', 'Space', { ctrlKey: true })
  await send(pressedSpace)
  expect(pressedSpace.defaultPrevented).toBe(true)
  await send(event('keyup', 'ControlLeft'))
  const repeat = event('keydown', 'Space', { repeat: true })
  await send(repeat)
  expect(repeat.defaultPrevented).toBe(true)
  await send(event('keyup', 'Space'))
  const plain = event('keydown', 'Space')
  await send(plain)
  expect(plain.defaultPrevented).toBe(false)
  const plainRepeat = event('keydown', 'Space', { repeat: true })
  await send(plainRepeat)
  expect(plainRepeat.defaultPrevented).toBe(false)
})

it('stays silent when the press was cancelled before the mic answered', async () => {
  startFailure = {
    error: new VoiceError(
      'mic-blocked',
      'The microphone is blocked for Roo.',
      'open-site-settings',
    ),
    afterMs: 40,
  }
  await openMessageBox()
  await send(input('keydown', true, 'AltRight'))
  await send(input('keyup', false, 'AltRight'))
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 70)))
  await settle()

  expect(errors).toEqual([])
})

it('the first script of the panel notes keys until they are taken', async () => {
  const script = await Bun.file(
    `${import.meta.dir}/../../public/early-keys.js`,
  ).text()
  // It holds a timer of ten seconds, which must not keep the test open.
  new Function('window', 'setTimeout', script)(window, () => {})
  const release = input('keyup', false, 'AltRight')
  window.dispatchEvent(release)

  expect(window.rooTakeEarlyKeys?.()).toEqual([release])
  window.dispatchEvent(release)
  expect(window.rooTakeEarlyKeys?.()).toEqual([])
  window.rooTakeEarlyKeys = undefined
})
