/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { VoiceSession } from './engines/types'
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
let started = 0
mock.module('./engines/recorderEngine', () => ({
  createRecorderEngine: () => ({
    start: async (): Promise<VoiceSession> => {
      started++
      return { stop: async () => 'spoken words', cancel: () => {} }
    },
  }),
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { usePushToTalk } = await import('./usePushToTalk')

let mode = ''
let transcripts: { text: string; hold: boolean }[] = []
function MessageBox() {
  mode = usePushToTalk({
    onTranscript: (text, { hold }) => transcripts.push({ text, hold }),
    chatId: null,
    listenToPageHotkey: true,
  }).mode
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
): PushToTalkSignal => ({ tabId, phase, seq: ++seq, at: Date.now() })
const relay = async (next: PushToTalkSignal) => {
  stored = next
  await act(async () => notify(next))
  await settle()
}

beforeEach(() => {
  stored = null
  started = 0
  focused = true
  transcripts = []
})
afterEach(closeMessageBox)

describe('a hold on the page that this panel took the focus from', () => {
  it('goes on in the panel the key opened', async () => {
    stored = signal('blur')
    await openMessageBox()

    expect({ started, mode }).toEqual({ started: 1, mode: 'hotkey' })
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
