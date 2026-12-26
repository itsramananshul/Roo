import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { VoiceSession } from './engines/types'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})
Object.defineProperty(dom.document, 'hasFocus', {
  configurable: true,
  value: () => true,
})

/** The last thing the page said before this panel was there. */
let pending: unknown = null
mock.module('sonner', () => ({
  toast: { error: () => {}, info: () => {}, dismiss: () => {} },
}))
mock.module('./voiceSettings', () => {
  const settings = {
    engine: 'provider',
    shortcut: ['AltRight'],
    shortcutEnabled: true,
  }
  return {
    DEFAULT_VOICE_SETTINGS: settings,
    isMacPlatform: () => true,
    localEngineLabel: () => 'This Mac',
    readVoiceSettings: async () => settings,
    resolveVoiceEngine: () => 'provider',
    resolveVoiceLanguage: () => 'en',
    voiceSettingsStorage: { watch: () => () => {} },
    withVoiceDefaults: () => settings,
  }
})
mock.module('@/lib/browser/panelTab', () => ({
  resolvePanelTabId: async () => 7,
}))
mock.module('./pushToTalkSignal', () => ({
  PENDING_PRESS_MAX_AGE_MS: 10_000,
  pushToTalkSignalStorage: {
    watch: () => () => {},
    getValue: async () => pending,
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
    return { opened: false }
  },
}))
let mic: string[] = []
mock.module('./engines/recorderEngine', () => ({
  createRecorderEngine: () => ({
    start: async (): Promise<VoiceSession> => {
      mic.push('on')
      return {
        stop: async () => {
          mic.push('kept')
          return ''
        },
        cancel: () => mic.push('dropped'),
      } as VoiceSession
    },
  }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { takeEarlyKeys, watchEarlyKeys } = await import('./earlyKeys')
const { usePushToTalk } = await import('./usePushToTalk')

function Mic() {
  usePushToTalk({
    chatId: 'c',
    onTranscript: () => {},
    listenToPageHotkey: true,
  })
  return null
}
let root: ReturnType<typeof createRoot> | undefined
const load = () =>
  act(async () => {
    root = createRoot(document.createElement('div'))
    root.render(createElement(Mic))
  })
const key = async (type: 'keydown' | 'keyup', code: string, altKey = false) => {
  const event = Object.assign(
    new dom.window.Event(type, { cancelable: true, bubbles: true }),
    { code, altKey, ctrlKey: false, shiftKey: false, metaKey: false },
  )
  await act(async () => {
    window.dispatchEvent(event as unknown as Event)
  })
  return event.defaultPrevented
}

beforeEach(() => {
  mic = []
  closed = []
  pending = { tabId: 7, phase: 'blur', seq: 1, at: Date.now() }
  watchEarlyKeys(window)
})
afterEach(async () => {
  await act(async () => root?.unmount())
})

describe('a panel opened by holding the key on the page', () => {
  it('records until the key is let go', async () => {
    await load()
    expect(mic).toEqual(['on'])
    await key('keyup', 'AltRight')
    expect(mic).toHaveLength(2)
    expect(closed).toEqual([])
  })

  it('drops the recording and closes when another key follows', async () => {
    await load()
    expect(await key('keydown', 'KeyL', true)).toBe(true)
    expect(mic).toEqual(['on', 'dropped'])
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    expect(closed).toEqual([7])
  })

  it('never records when another key came while it was loading', async () => {
    await key('keydown', 'KeyL', true)
    await key('keyup', 'AltRight')
    await load()
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    expect(mic).toEqual([])
    expect(closed).toEqual([7])
  })

  it('never records when the key was let go while it was loading', async () => {
    await key('keyup', 'AltRight')
    await load()
    expect(mic).toEqual([])
    expect(closed).toEqual([])
  })

  it('stops, and types the letter, when the release was never seen', async () => {
    await load()
    expect(await key('keydown', 'KeyE')).toBe(false)
    expect(mic).toHaveLength(2)
    expect(closed).toEqual([])
  })

  it('stops collecting keys also when no hold opened it', async () => {
    pending = null
    await load()
    await key('keydown', 'KeyE')
    expect(takeEarlyKeys()).toEqual([])
  })

  it('never records for a hold on another tab', async () => {
    pending = { tabId: 8, phase: 'blur', seq: 1, at: Date.now() }
    await load()
    expect(mic).toEqual([])
  })
})
