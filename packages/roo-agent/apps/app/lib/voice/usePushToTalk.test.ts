import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { PushToTalkPhase } from './hotkeyMessages'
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
// The panel took the focus when it opened.
Object.assign(dom.document, { hasFocus: () => true })

mock.module('sonner', () => ({ toast: { error: () => {}, info: () => {} } }))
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
  resolvePanelTabId: async () => 1,
}))
let pending: PushToTalkSignal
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
mock.module('./transcriptionClient', () => ({
  isLocalTranscriptionAvailable: async () => false,
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))
/** What became of each recording. */
let recordings: ('running' | 'cancelled' | 'written down')[] = []
mock.module('./engines/recorderEngine', () => ({
  createRecorderEngine: () => ({
    start: async () => {
      const index = recordings.push('running') - 1
      return {
        stop: async () => {
          recordings[index] = 'written down'
          return 'words'
        },
        cancel: () => {
          recordings[index] = 'cancelled'
        },
      }
    },
  }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { usePushToTalk } = await import('./usePushToTalk')

function Mic() {
  usePushToTalk({
    onTranscript: () => {},
    chatId: null,
    listenToPageHotkey: true,
  })
  return null
}

const input = (type: string, init: Record<string, unknown>) =>
  act(async () => {
    const flags = {
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }
    window.dispatchEvent(
      Object.assign(new dom.window.Event(type), flags, init) as Event,
    )
  })

let root: ReturnType<typeof createRoot>
const openPanel = () =>
  act(async () => {
    root = createRoot(document.createElement('div'))
    root.render(createElement(Mic))
  })

let seq = 0
beforeEach(() => {
  recordings = []
  seq += 1
  // The press opened this panel and the page lost the focus to it.
  pending = {
    tabId: 1,
    phase: 'blur' satisfies PushToTalkPhase,
    seq,
    at: Date.now(),
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
})

describe('a panel opened by the push-to-talk key', () => {
  it('does not record when the key went up while it was loading', async () => {
    await input('keyup', { code: 'AltRight' })
    await openPanel()
    expect(recordings).toEqual([])
  })

  it('drops the recording when a character is typed with the key', async () => {
    await openPanel()
    expect(recordings).toEqual(['running'])
    await input('keydown', { code: 'KeyL', altKey: true })
    expect(recordings).toEqual(['cancelled'])
  })

  it('drops the recording when the pointer shows the key is up', async () => {
    await openPanel()
    await input('pointermove', { altKey: true })
    expect(recordings).toEqual(['running'])
    await input('pointermove', {})
    expect(recordings).toEqual(['cancelled'])
  })
})
